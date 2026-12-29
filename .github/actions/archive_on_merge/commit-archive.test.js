// Run with: node --test .github/actions/archive_on_merge/commit-archive.test.js
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");

const {
  fileChangesFromRawDiff,
  upsertBranch,
  createSignedCommit,
} = require("./commit-archive.cjs");

const b64 = (text) => Buffer.from(text).toString("base64");

/**
 * Start a stub GitHub API on a random port. `handler(url, req, body)` returns
 * either an array/object sent as 200 JSON when it has no `status`, or a
 * { status, body, headers } object. Every request is recorded in `requests`.
 */
async function stubApi(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      const result = handler(url, req, body) ?? {};
      const wrapped = typeof result.status === "number";
      res.writeHead(wrapped ? result.status : 200, {
        "content-type": "application/json",
        ...(wrapped ? (result.headers ?? {}) : {}),
      });
      res.end(JSON.stringify(wrapped ? (result.body ?? {}) : result));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REPO = "owner/repo";
const BRANCH = "archive-on-merge/foo";

/** One `git diff --raw -z` entry. The new oid is derived from `id`. */
const oidOf = (id) => id.padStart(40, "0");
const raw = (status, filePath, { mode = "100644", id = "1" } = {}) =>
  `:100644 ${mode} ${"0".repeat(40)} ${oidOf(id)} ${status}\0${filePath}\0`;

test("fileChangesFromRawDiff turns A, M and T into additions with the staged bytes", () => {
  const blobs = { [oidOf("a")]: "alpha", [oidOf("b")]: "mu", [oidOf("c")]: "tau" };
  const result = fileChangesFromRawDiff(
    raw("A", "a.md", { id: "a" }) +
      raw("M", "dir/my file.md", { id: "b", mode: "100755" }) +
      raw("T", "t.md", { id: "c" }),
    (oid) => Buffer.from(blobs[oid])
  );
  assert.deepStrictEqual(result, {
    additions: [
      { path: "a.md", contents: b64("alpha") },
      { path: "dir/my file.md", contents: b64("mu") },
      { path: "t.md", contents: b64("tau") },
    ],
    deletions: [],
  });
});

test("fileChangesFromRawDiff turns D into a deletion without reading a blob", () => {
  const result = fileChangesFromRawDiff(raw("D", "gone.md", { mode: "000000" }), () => {
    throw new Error("must not read a deleted file");
  });
  assert.deepStrictEqual(result, { additions: [], deletions: [{ path: "gone.md" }] });
});

test("fileChangesFromRawDiff refuses symlinks and submodules without reading them", () => {
  for (const mode of ["120000", "160000"]) {
    assert.throws(
      () =>
        fileChangesFromRawDiff(raw("A", "link.md", { mode }), () => {
          throw new Error("must not read it");
        }),
      new RegExp(`'link\\.md' is not a regular file \\(git mode ${mode}\\)`)
    );
  }
});

test("fileChangesFromRawDiff rejects an unknown status or a malformed entry", () => {
  const read = () => Buffer.from("");
  assert.throws(() => fileChangesFromRawDiff(raw("U", "conflict.md"), read), /'U'.*conflict\.md/);
  assert.throws(() => fileChangesFromRawDiff(raw("R100", "old.md"), read), /'R100'.*old\.md/);
  assert.throws(() => fileChangesFromRawDiff("A\0a.md\0", read), /Malformed/);
  assert.throws(() => fileChangesFromRawDiff(raw("A", "a.md").split("\0")[0], read), /Malformed/);
});

test("fileChangesFromRawDiff warns about an executable file and still adds it", () => {
  const warnings = [];
  const result = fileChangesFromRawDiff(
    raw("A", "plain.md") + raw("A", "run.sh", { mode: "100755" }),
    () => Buffer.from("x"),
    (message) => warnings.push(message)
  );
  assert.deepStrictEqual(result.additions.map((file) => file.path), ["plain.md", "run.sh"]);
  assert.deepStrictEqual(warnings, ['"run.sh" loses its executable flag in the archive commit.']);
});

test("fileChangesFromRawDiff refuses a path that is not UTF-8", () => {
  for (const status of ["A", "D"]) {
    const bytes = Buffer.from(raw(status, "caf\xe9.md"), "latin1");
    assert.throws(
      () => fileChangesFromRawDiff(bytes.toString(), () => Buffer.from("")),
      /not a valid UTF-8 path/
    );
  }
  const valid = fileChangesFromRawDiff(raw("D", "café.md"), () => Buffer.from(""));
  assert.deepStrictEqual(valid.deletions, [{ path: "café.md" }]);
});

test("fileChangesFromRawDiff returns empty lists for empty input", () => {
  assert.deepStrictEqual(fileChangesFromRawDiff("", () => Buffer.from("")), {
    additions: [],
    deletions: [],
  });
});

test("upsertBranch creates a new branch with one POST and no PATCH", async (t) => {
  const api = await stubApi(t, () => ({ status: 201, body: { ref: `refs/heads/${BRANCH}` } }));
  await upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA });
  assert.deepStrictEqual(
    api.requests.map((r) => [r.method, r.path, r.body]),
    [["POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: SHA }]]
  );
});

test("upsertBranch force-resets a leftover branch after a 422", async (t) => {
  const api = await stubApi(t, (url, req) =>
    req.method === "POST"
      ? { status: 422, body: { message: "Reference already exists" } }
      : { status: 200, body: {} }
  );
  await upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA });
  assert.deepStrictEqual(
    api.requests.map((r) => [r.method, r.path, r.body]),
    [
      ["POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: SHA }],
      ["PATCH", `/repos/${REPO}/git/refs/heads/${BRANCH}`, { sha: SHA, force: true }],
    ]
  );
});

test("upsertBranch sends the GitHub REST headers", async (t) => {
  const api = await stubApi(t, () => ({ status: 201, body: {} }));
  await upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA });
  const { headers } = api.requests[0];
  assert.strictEqual(headers.authorization, "Bearer tkn");
  assert.strictEqual(headers.accept, "application/vnd.github+json");
  assert.strictEqual(headers["x-github-api-version"], "2022-11-28");
});

test("upsertBranch throws on a non-rate-limit 403 without trying PATCH", async (t) => {
  const api = await stubApi(t, () => ({ status: 403, body: { message: "Resource not accessible" } }));
  await assert.rejects(
    upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA }),
    /403/
  );
  assert.deepStrictEqual(api.requests.map((r) => r.method), ["POST"]);
});

test("upsertBranch throws when the PATCH fails", async (t) => {
  const api = await stubApi(t, (url, req) =>
    req.method === "POST" ? { status: 422, body: {} } : { status: 404, body: {} }
  );
  await assert.rejects(
    upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA }),
    /404/
  );
});

test("upsertBranch reports why the create failed when the reset fails too", async (t) => {
  const api = await stubApi(t, (url, req) =>
    req.method === "POST"
      ? { status: 422, body: { message: "Repository rule violations found" } }
      : { status: 422, body: { message: "Reference does not exist" } }
  );
  await assert.rejects(
    upsertBranch({ apiUrl: api.url, token: "tkn", repo: REPO, branch: BRANCH, sha: SHA }),
    /Repository rule violations found.*Reference does not exist/
  );
});

const FILE_CHANGES = {
  additions: [{ path: "a.md", contents: b64("alpha") }],
  deletions: [{ path: "gone.md" }],
};

const commitWith = (api) =>
  createSignedCommit({
    graphqlUrl: `${api.url}/graphql`,
    token: "tkn",
    repo: REPO,
    branch: BRANCH,
    expectedHeadOid: SHA,
    headline: "docs: archive",
    fileChanges: FILE_CHANGES,
  });

test("createSignedCommit sends the mutation input as variables and returns the commit", async (t) => {
  const commit = { oid: "f".repeat(40), url: "https://example.test/commit" };
  const api = await stubApi(t, () => ({ data: { createCommitOnBranch: { commit } } }));
  assert.deepStrictEqual(await commitWith(api), commit);
  assert.strictEqual(api.requests.length, 1);
  const { method, path: requestPath, headers, body } = api.requests[0];
  assert.deepStrictEqual([method, requestPath], ["POST", "/graphql"]);
  assert.strictEqual(headers.authorization, "Bearer tkn");
  assert.match(body.query, /createCommitOnBranch\(input: \$input\)/);
  assert.deepStrictEqual(body.variables.input, {
    branch: { repositoryNameWithOwner: REPO, branchName: BRANCH },
    message: { headline: "docs: archive" },
    expectedHeadOid: SHA,
    fileChanges: FILE_CHANGES,
  });
});

test("createSignedCommit throws on GraphQL errors, which arrive with HTTP 200", async (t) => {
  const api = await stubApi(t, () => ({
    data: { createCommitOnBranch: null },
    errors: [{ message: "Expected branch to point to another commit" }],
  }));
  await assert.rejects(commitWith(api), /Expected branch to point to another commit/);
});

test("createSignedCommit throws on an HTTP failure or a missing commit", async (t) => {
  const unauthorized = await stubApi(t, () => ({ status: 401, body: { message: "Bad credentials" } }));
  await assert.rejects(commitWith(unauthorized), /401 Bad credentials/);
  const empty = await stubApi(t, () => ({ data: {} }));
  await assert.rejects(commitWith(empty), /no commit/);
});

const SCRIPT = path.join(__dirname, "commit-archive.cjs");
const OLD_FILE = "openspec/changes/foo/tasks.md";
const NEW_FILE = "openspec/changes/archive/2026-01-01-foo/tasks.md";

/** A temp repo with one commit and, unless `staged` is false, a staged archive move. */
function archiveRepo(t, { staged = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
      { cwd: dir, encoding: "utf8" }
    ).trim();
  git("init", "-q");
  // The caller's module type must not reach the script (#124).
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.mkdirSync(path.join(dir, path.dirname(OLD_FILE)), { recursive: true });
  fs.writeFileSync(path.join(dir, OLD_FILE), "- [x] done\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  if (staged) {
    fs.mkdirSync(path.join(dir, path.dirname(NEW_FILE)), { recursive: true });
    fs.renameSync(path.join(dir, OLD_FILE), path.join(dir, NEW_FILE));
    git("add", "openspec/");
  }
  return { dir, git, head: git("rev-parse", "HEAD") };
}

/** Run the script asynchronously, so the in-process stub server can answer it. */
function runScript(dir, api, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          BRANCH,
          CHANGES: "foo",
          GITHUB_REPOSITORY: REPO,
          GITHUB_TOKEN: "tkn",
          GITHUB_API_URL: api.url,
          GITHUB_GRAPHQL_URL: `${api.url}/graphql`,
          ...env,
        },
      },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })
    );
  });
}

const OID = "a".repeat(40);
const committed = { data: { createCommitOnBranch: { commit: { oid: OID, url: "https://example.test/c" } } } };

for (const leftover of [false, true]) {
  test(`the script commits a staged archive move ${leftover ? "over a leftover branch" : "to a new branch"}`, async (t) => {
    const { dir, head } = archiveRepo(t);
    const api = await stubApi(t, (url, req) => {
      if (url.pathname === "/graphql") return committed;
      return leftover && req.method === "POST"
        ? { status: 422, body: { message: "Reference already exists" } }
        : { status: 201, body: {} };
    });
    const result = await runScript(dir, api);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(OID));
    assert.deepStrictEqual(
      api.requests.map((r) => r.method),
      leftover ? ["POST", "PATCH", "POST"] : ["POST", "POST"]
    );
    assert.strictEqual(api.requests[0].body.sha, head);
    const { input } = api.requests.at(-1).body.variables;
    assert.strictEqual(input.expectedHeadOid, head);
    assert.strictEqual(input.message.headline, "docs(openspec): archive completed change(s) - foo");
    assert.deepStrictEqual(input.fileChanges, {
      additions: [{ path: NEW_FILE, contents: b64("- [x] done\n") }],
      deletions: [{ path: OLD_FILE }],
    });
  });
}

test("the script refuses bad input before it sends a request", async (t) => {
  const { dir } = archiveRepo(t);
  const api = await stubApi(t, () => ({}));
  for (const [env, message] of [
    [{ BRANCH: "" }, /BRANCH/],
    [{ BRANCH: "master" }, /BRANCH/],
    [{ BRANCH: "archive-on-merge/" }, /BRANCH/],
    [{ CHANGES: "" }, /CHANGES/],
    [{ GITHUB_REPOSITORY: "not-a-repo" }, /GITHUB_REPOSITORY/],
    [{ GITHUB_TOKEN: "" }, /GITHUB_TOKEN/],
  ]) {
    const result = await runScript(dir, api, env);
    assert.notStrictEqual(result.code, 0);
    assert.match(result.stderr, message);
  }
  assert.strictEqual(api.requests.length, 0);
});

test("the script fails without a request when nothing is staged", async (t) => {
  const { dir } = archiveRepo(t, { staged: false });
  const api = await stubApi(t, () => ({}));
  const result = await runScript(dir, api);
  assert.notStrictEqual(result.code, 0);
  assert.match(result.stderr, /Nothing is staged/);
  assert.strictEqual(api.requests.length, 0);
});

test("the script never follows a staged symlink", async (t) => {
  const { dir, git } = archiveRepo(t);
  const secret = path.join(dir, "secret.txt");
  fs.writeFileSync(secret, "do-not-publish");
  fs.symlinkSync(secret, path.join(dir, path.dirname(NEW_FILE), "design.md"));
  git("add", "openspec/");
  const api = await stubApi(t, () => ({}));
  const result = await runScript(dir, api);
  assert.notStrictEqual(result.code, 0);
  assert.match(result.stderr, /design\.md' is not a regular file/);
  assert.strictEqual(api.requests.length, 0);
});

test("the script sends the staged bytes, not a later working-tree edit", async (t) => {
  const { dir } = archiveRepo(t);
  fs.writeFileSync(path.join(dir, NEW_FILE), "changed after staging");
  const api = await stubApi(t, (url) => (url.pathname === "/graphql" ? committed : { status: 201, body: {} }));
  const result = await runScript(dir, api);
  assert.strictEqual(result.code, 0, result.stderr);
  assert.strictEqual(
    api.requests.at(-1).body.variables.input.fileChanges.additions[0].contents,
    b64("- [x] done\n")
  );
});
