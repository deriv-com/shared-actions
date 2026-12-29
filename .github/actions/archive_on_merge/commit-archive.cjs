#!/usr/bin/env node
// Commit the staged archive through the GitHub API and point the archive
// branch at it. Used by the reusable archive-on-merge workflow.
//
// A local `git commit` pushed with GITHUB_TOKEN is unsigned, so the push fails
// in any repository that requires signed commits (issue #228). GitHub signs a
// commit that a GitHub App token creates through the GraphQL
// `createCommitOnBranch` mutation, and GITHUB_TOKEN is such a token, so callers
// need no extra secrets.
//
// `.cjs` so a caller's `"type": "module"` package.json cannot turn this into
// an ES module (#124).
//
// Requires Node.js 18 or newer for global `fetch`.

const { execFileSync } = require("child_process");
const { fetchWithRetry, isValidRepo } = require("./archive-on-merge.cjs");

const BRANCH_PREFIX = "archive-on-merge/";
const STATUS_ADDITION = new Set(["A", "M", "T"]);
const EXECUTABLE_MODE = "100755";
const REGULAR_FILE_MODES = new Set(["100644", EXECUTABLE_MODE]);

/**
 * `{ additions, deletions }` for `createCommitOnBranch` from the output of
 * `git diff --cached --raw --no-abbrev --no-renames -z`. Pure function.
 *
 * `readBlob(oid)` returns the staged bytes. Contents come from the index and
 * never from the working tree, and only regular files are accepted: opening a
 * path would follow a symlink that a merged PR put under openspec/, and publish
 * whatever it points at (the job's token, for example) in the archive commit.
 *
 * The mutation has no file mode, so an executable file is archived as a plain
 * one. `warn(message)` reports it; failing would lose the whole archive.
 */
function fileChangesFromRawDiff(rawZ, readBlob, warn = () => {}) {
  const fields = rawZ.split("\0");
  if (fields[fields.length - 1] === "") {
    fields.pop();
  }
  const additions = [];
  const deletions = [];
  for (let i = 0; i < fields.length; i += 2) {
    const filePath = fields[i + 1];
    // ":<old mode> <new mode> <old oid> <new oid> <status>"
    const match = fields[i].match(
      /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z]\d*)$/
    );
    if (!match || filePath === undefined) {
      throw new Error(`Malformed git diff output: '${fields[i]}'.`);
    }
    // git paths are bytes. One that is not UTF-8 decodes to U+FFFD, and the API
    // would then get the name of a different file.
    if (filePath.includes("\uFFFD")) {
      throw new Error(`'${filePath}' is not a valid UTF-8 path; rename the file.`);
    }
    const [, mode, oid, status] = match;
    if (status === "D") {
      deletions.push({ path: filePath });
    } else if (!STATUS_ADDITION.has(status)) {
      throw new Error(
        `Unsupported git status '${status}' for '${filePath}'; expected A, M, T or D.`
      );
    } else if (!REGULAR_FILE_MODES.has(mode)) {
      throw new Error(
        `'${filePath}' is not a regular file (git mode ${mode}); refusing to archive it.`
      );
    } else {
      if (mode === EXECUTABLE_MODE) {
        warn(`${JSON.stringify(filePath)} loses its executable flag in the archive commit.`);
      }
      additions.push({
        path: filePath,
        contents: readBlob(oid).toString("base64"),
      });
    }
  }
  return { additions, deletions };
}

/** POST/PATCH JSON to the GitHub API with the retry policy of the detect step. */
function sendJson({ url, method, token, body, retry }) {
  return fetchWithRetry(
    url,
    {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "deriv-com/shared-actions archive_on_merge",
      },
      body: JSON.stringify(body),
    },
    retry
  );
}

/** "422 Reference already exists" — the status plus GitHub's own message. */
async function describeFailure(response) {
  let message = response.statusText;
  try {
    message = (await response.json()).message ?? message;
  } catch (_err) {
    // Not JSON; the status line is all there is.
  }
  return `${response.status} ${message}`;
}

/**
 * Point `branch` at `sha`, creating it if needed. The workflow has already
 * checked that no open PR uses the branch, so an existing one is a leftover
 * from an archive PR closed without merging and is safe to reset.
 *
 * Retrying the POST is safe: if the first attempt did create the branch, the
 * retry gets a 422 and falls through to the PATCH, which is idempotent.
 */
async function upsertBranch({ apiUrl, token, repo, branch, sha, retry }) {
  const refs = `${apiUrl}/repos/${repo}/git/refs`;
  const created = await sendJson({
    url: refs,
    method: "POST",
    token,
    body: { ref: `refs/heads/${branch}`, sha },
    retry,
  });
  if (created.ok) {
    return;
  }
  const createFailure = await describeFailure(created);
  if (created.status !== 422) {
    throw new Error(`Could not create branch ${branch}: ${createFailure}.`);
  }
  const reset = await sendJson({
    url: `${refs}/heads/${branch}`,
    method: "PATCH",
    token,
    body: { sha, force: true },
    retry,
  });
  if (!reset.ok) {
    // 422 also covers failures other than "already exists", so report both.
    throw new Error(
      `Could not create branch ${branch} (${createFailure}) or reset it ` +
        `(${await describeFailure(reset)}).`
    );
  }
}

const CREATE_COMMIT = `mutation ($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid url } }
}`;

/**
 * Commit `fileChanges` on top of `expectedHeadOid` and return `{ oid, url }`.
 *
 * If a response is lost after GitHub made the commit, the retry fails on
 * `expectedHeadOid`. That fails the run instead of committing twice, and a
 * re-run resets the branch and starts again.
 */
async function createSignedCommit({
  graphqlUrl,
  token,
  repo,
  branch,
  expectedHeadOid,
  headline,
  fileChanges,
  retry,
}) {
  const response = await sendJson({
    url: graphqlUrl,
    method: "POST",
    token,
    body: {
      query: CREATE_COMMIT,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: repo, branchName: branch },
          message: { headline },
          expectedHeadOid,
          fileChanges,
        },
      },
    },
    retry,
  });
  if (!response.ok) {
    throw new Error(
      `Could not commit to ${branch}: ${await describeFailure(response)}.`
    );
  }
  // GraphQL reports failures with HTTP 200 and an `errors` array.
  const { data, errors } = await response.json();
  if (errors?.length) {
    throw new Error(`Could not commit to ${branch}: ${errors[0].message}`);
  }
  const commit = data?.createCommitOnBranch?.commit;
  if (!commit?.oid) {
    throw new Error(`Could not commit to ${branch}: GitHub returned no commit.`);
  }
  return commit;
}

async function main() {
  const {
    BRANCH: branch = "",
    CHANGES: changes = "",
    GITHUB_REPOSITORY: repo = "",
    GITHUB_TOKEN: token,
    GITHUB_API_URL: apiUrl = "https://api.github.com",
    GITHUB_GRAPHQL_URL: graphqlUrl = "https://api.github.com/graphql",
  } = process.env;
  // This script force-resets a branch, so refuse any name outside its own prefix.
  if (!branch.startsWith(BRANCH_PREFIX) || branch === BRANCH_PREFIX) {
    throw new Error(`BRANCH must start with '${BRANCH_PREFIX}', got '${branch}'.`);
  }
  if (!changes) {
    throw new Error("CHANGES is required.");
  }
  if (!isValidRepo(repo)) {
    throw new Error(`GITHUB_REPOSITORY must be owner/repo, got '${repo}'.`);
  }
  if (!token) {
    throw new Error("GITHUB_TOKEN is required.");
  }

  const git = (...args) =>
    execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
  const sha = git("rev-parse", "HEAD").toString().trim();
  // --no-renames: the mutation has no rename, only additions and deletions.
  const fileChanges = fileChangesFromRawDiff(
    git("diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z").toString(),
    (oid) => git("cat-file", "blob", oid),
    (message) => console.log(`::warning::${message}`)
  );
  if (!fileChanges.additions.length && !fileChanges.deletions.length) {
    throw new Error("Nothing is staged, so there is nothing to commit.");
  }

  await upsertBranch({ apiUrl, token, repo, branch, sha });
  const commit = await createSignedCommit({
    graphqlUrl,
    token,
    repo,
    branch,
    expectedHeadOid: sha,
    headline: `docs(openspec): archive completed change(s) - ${changes}`,
    fileChanges,
  });
  console.log(`Committed ${commit.oid} to ${branch}: ${commit.url}`);
}

module.exports = {
  fileChangesFromRawDiff,
  upsertBranch,
  createSignedCommit,
  main,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
