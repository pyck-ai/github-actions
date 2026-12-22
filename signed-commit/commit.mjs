#!/usr/bin/env node
// signed-commit: commit the staged changes to a branch through GitHub's
// GraphQL API, so GitHub signs the commit for the GitHub App that owns the token.
//
// Plain ESM, Node stdlib only, no build step: it runs as a `node24` JavaScript
// action on the runner's bundled Node. Every effect (git, fetch, the log, sleep) is
// injected into `run`, so the rules are testable without git, a network or a wait.
// The entry point at the bottom only wires env and outputs.

import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { setTimeout as realSleep } from "node:timers/promises";

export const STALE_HEAD = "Expected branch to point to";
const DEFAULT_GRAPHQL_URL = "https://api.github.com/graphql";
const BODY_LIMIT = 2000;
// 499 is what GitHub's front end answers when it drops a request (empty body).
const RETRY_STATUSES = new Set([499, 500, 502, 503, 504]);
// GitHub's guidance: wait the `retry-after` header when it is present, otherwise
// back off exponentially, and give up after a set number of retries. The wait
// before retry n is BACKOFF_BASE_MS * 2 ** (n - 1): 2 s, then 4 s.
const MAX_ATTEMPTS = 3;
// The limit of one attempt, reading the body included. The request normally
// answers within seconds, so one that is still open after this has hung.
const REQUEST_TIMEOUT_MS = 30_000;
const BACKOFF_BASE_MS = 2000;
const MAX_RETRY_AFTER_MS = 60_000;

const MUTATION = `
mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid url } }
}
`;

/**
 * @typedef {{ path: string }} Deletion
 * @typedef {{ path: string, contents: string }} Addition
 * @typedef {{ additions: Addition[], deletions: Deletion[] }} Changes
 * @typedef {(args: string[]) => Buffer} Git runs git and returns stdout; throws on a non-zero exit.
 * @typedef {{
 *   token: string, branch: string, message: string,
 *   repository: string, graphqlUrl: string,
 * }} Inputs
 * @typedef {{ sha: string, url: string, committed: boolean, stale: boolean }} Outputs
 * @typedef {(
 *   { kind: "ok", oid: string, url: string }
 *   | { kind: "stale", message: string }
 *   | { kind: "error", message: string }
 *   | { kind: "transient", message: string, label: string, retryAfterMs?: number }
 * )} Result One attempt's outcome. `transient` is a failure worth another attempt; `label` names it for the log.
 */

/**
 * Split `git diff --cached --no-renames --name-status -z` output into the
 * paths to add (added, modified, type-changed) and the paths to delete.
 * @param {Buffer | string} raw
 * @returns {{ added: string[], deleted: string[] }}
 */
export function parseNameStatus(raw) {
  const fields = Buffer.from(raw).toString("utf8").split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2 !== 0) {
    throw new Error("unexpected git diff output: status and path fields do not pair up");
  }
  const added = [];
  const deleted = [];
  for (let i = 0; i < fields.length; i += 2) {
    const status = /** @type {string} */ (fields[i]);
    const path = /** @type {string} */ (fields[i + 1]);
    (status === "D" ? deleted : added).push(path);
  }
  return { added, deleted };
}

/**
 * The changes staged in the index, relative to HEAD. Contents come from the
 * index (`git show :<path>`), not the working tree, as raw bytes in base64.
 * @param {Git} git
 * @returns {Changes}
 */
export function readStaged(git) {
  const { added, deleted } = parseNameStatus(
    git(["diff", "--cached", "--no-renames", "--name-status", "-z"]),
  );
  return {
    additions: added.map((path) => ({
      path,
      contents: git(["show", `:${path}`]).toString("base64"),
    })),
    deletions: deleted.map((path) => ({ path })),
  };
}

/**
 * The GraphQL variables of createCommitOnBranch. No author, committer or
 * signature is set: any of them stops GitHub from signing the commit.
 * @param {{ repository: string, branch: string, message: string, expectedHeadOid: string, changes: Changes }} p
 */
export function buildVariables({ repository, branch, message, expectedHeadOid, changes }) {
  const text = message.replace(/\r\n/g, "\n");
  const newline = text.indexOf("\n");
  const headline = newline === -1 ? text : text.slice(0, newline);
  const body = newline === -1 ? "" : text.slice(newline + 1).trim();
  return {
    input: {
      branch: { repositoryNameWithOwner: repository, branchName: branch },
      message: { headline, body },
      expectedHeadOid,
      fileChanges: { additions: changes.additions, deletions: changes.deletions },
    },
  };
}

/** @param {string} text */
export function truncate(text) {
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}...` : text;
}

/**
 * Judge a GraphQL response body. The stale-head error is its own kind so the
 * caller can set `stale`; every other error is a plain failure.
 * @param {string} body
 * @returns {{ kind: "ok", oid: string, url: string } | { kind: "stale", message: string } | { kind: "error", message: string }}
 */
export function classifyResponse(body) {
  let result;
  try {
    result = JSON.parse(body);
  } catch {
    return { kind: "error", message: `response is not JSON: ${truncate(body)}` };
  }
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  if (errors.length > 0) {
    const message = errors.map((e) => String(e?.message ?? "")).join("; ");
    return message.includes(STALE_HEAD)
      ? { kind: "stale", message }
      : { kind: "error", message: `createCommitOnBranch failed: ${truncate(message)}` };
  }
  const commit = result?.data?.createCommitOnBranch?.commit;
  if (typeof commit?.oid !== "string" || typeof commit?.url !== "string") {
    return { kind: "error", message: `response has no commit: ${truncate(body)}` };
  }
  return { kind: "ok", oid: commit.oid, url: commit.url };
}

/**
 * The `retry-after` header in milliseconds, capped at MAX_RETRY_AFTER_MS, or
 * undefined when it is absent or not a number of seconds.
 * @param {string | null | undefined} header
 */
function parseRetryAfter(header) {
  if (header == null || !/^\d+$/.test(header.trim())) return undefined;
  return Math.min(Number(header.trim()) * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * A response header made safe to log, or "-" when there is none. The value is
 * untrusted: only the listed characters are kept, so it can neither start a new
 * line nor hold a `##[` workflow command, which the runner finds anywhere in a
 * line.
 * @param {Response | undefined} response
 * @param {string} name
 */
function logHeader(response, name) {
  const value = response?.headers.get(name);
  return value ? value.slice(0, 100).replace(/[^\w .:;/()+-]/g, "?") : "-";
}

/**
 * Send the mutation once and log one line about the attempt; never rejects.
 * An HTTP error that GitHub's gateway can answer for a request that did not
 * reach the API (RETRY_STATUSES), a network error and the request timeout
 * (REQUEST_TIMEOUT_MS) come back as `transient`.
 *
 * `AbortSignal.timeout` rejects with a `TimeoutError`; nothing else aborts the
 * request, so there is no `AbortError` to name.
 * @param {{ fetch: typeof fetch, url: string, token: string, variables: object, attempt: number, log: (line: string) => void }} p
 * @returns {Promise<Result>}
 */
export async function createCommit({ fetch, url, token, variables, attempt, log }) {
  let response;
  let body;
  const started = performance.now();
  /** @param {number | string} status */
  const report = (status) =>
    log(
      `request: attempt=${attempt} status=${status} ` +
        `duration=${((performance.now() - started) / 1000).toFixed(1)}s ` +
        `server=${logHeader(response, "server")} ` +
        `x-github-request-id=${logHeader(response, "x-github-request-id")}`,
    );
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: MUTATION, variables }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    body = await response.text();
  } catch (err) {
    const timedOut = /** @type {{ name?: string }} */ (err)?.name === "TimeoutError";
    const cause = timedOut ? "timeout" : "network-error";
    // The headers can have arrived before reading the body failed.
    report(response ? `${cause} http=${response.status}` : cause);
    const label = timedOut ? `timeout after ${REQUEST_TIMEOUT_MS / 1000} s` : "network error";
    return { kind: "transient", message: `request failed: ${errorText(err)}`, label };
  }
  report(response.status);
  if (!response.ok) {
    const message = `HTTP ${response.status}: ${truncate(body)}`;
    if (!RETRY_STATUSES.has(response.status)) return { kind: "error", message };
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    return {
      kind: "transient",
      message,
      label: `HTTP ${response.status}`,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
  return classifyResponse(body);
}

/**
 * Parse the action's inputs from the INPUT_* env vars.
 * @param {Record<string, string | undefined>} env
 * @returns {Inputs}
 */
export function readInputs(env) {
  /** @param {string} name */
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  /** @param {string} name */
  const required = (name) => {
    const value = input(name);
    if (value === "") throw new Error(`the ${name} input is required`);
    return value;
  };
  const token = required("token");
  const branch = required("branch");
  const message = env["INPUT_MESSAGE"] ?? "";
  if (message.split("\n")[0]?.trim() === "") {
    throw new Error("the message input is required and its first line is the commit headline");
  }
  const repository = input("repository") || env["GITHUB_REPOSITORY"] || "";
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    throw new Error(`repository must be owner/name, got "${repository}"`);
  }
  return {
    token,
    branch,
    message,
    repository,
    graphqlUrl: input("graphql-url") || env["GITHUB_GRAPHQL_URL"] || DEFAULT_GRAPHQL_URL,
  };
}

/**
 * Commit the staged changes on top of HEAD. A transient failure (HTTP 499,
 * 500, 502, 503, 504, a network error or the request timeout) is retried, up to
 * MAX_ATTEMPTS attempts. Between attempts it waits the response's `retry-after`
 * (at most MAX_RETRY_AFTER_MS) when there is one, but never less than the
 * backoff, BACKOFF_BASE_MS doubled each time (2 s, then 4 s). GraphQL errors and
 * other 4xx are not retried; when one ends the run after a transient failure,
 * the error names the earlier attempts.
 *
 * Retrying cannot commit twice: every attempt sends the same expectedHeadOid,
 * so if an earlier attempt landed server side, the next one is refused as
 * stale. That case is reported as an error and never as success, because the
 * action cannot tell our own commit from someone else's push. Either way a
 * rerun of the job is the recovery: it checks out the new tip, and if our
 * commit landed it finds nothing staged and goes on to the later steps. If the
 * branch moved before the first attempt, GitHub refuses the commit with no
 * retry and the step fails with `stale=true`.
 *
 * Failures are returned as `error`, with the outputs a caller should still set.
 * @param {{ inputs: Inputs, git: Git, fetch: typeof fetch, log: (line: string) => void, sleep?: (ms: number) => Promise<void> }} deps
 * @returns {Promise<{ outputs: Outputs, error?: string }>}
 */
export async function run({ inputs, git, fetch, log, sleep = realSleep }) {
  /** @type {Outputs} */
  const outputs = { sha: "", url: "", committed: false, stale: false };

  let changes;
  let expectedHeadOid;
  try {
    changes = readStaged(git);
    expectedHeadOid = git(["rev-parse", "HEAD"]).toString("utf8").trim();
  } catch (err) {
    return { outputs, error: `could not read the staged changes: ${errorText(err)}` };
  }
  if (changes.additions.length === 0 && changes.deletions.length === 0) {
    log("nothing staged");
    return { outputs };
  }

  log(
    `committing ${changes.additions.length} added or changed and ${changes.deletions.length} deleted ` +
      `file(s) to ${inputs.branch} on top of ${expectedHeadOid}`,
  );
  const variables = buildVariables({
    repository: inputs.repository,
    branch: inputs.branch,
    message: inputs.message,
    expectedHeadOid,
    changes,
  });
  /** @type {string[]} the failed attempts, as "attempt <n> failed (<label>)" */
  const failed = [];
  const send = () =>
    createCommit({
      fetch,
      url: inputs.graphqlUrl,
      token: inputs.token,
      variables,
      attempt: failed.length + 1,
      log,
    });
  let result = await send();
  let exhausted = false;
  while (result.kind === "transient") {
    failed.push(`attempt ${failed.length + 1} failed (${result.label})`);
    if (failed.length === MAX_ATTEMPTS) {
      exhausted = true;
      result = {
        kind: "error",
        message:
          `${result.message} (after ${MAX_ATTEMPTS} attempts). The commit may have landed. ` +
          `Rerun the job: if the commit is there, the rerun finds nothing staged and runs the ` +
          `later steps; if not, it commits again.`,
      };
      break;
    }
    const backoff = BACKOFF_BASE_MS * 2 ** (failed.length - 1);
    const wait = Math.max(result.retryAfterMs ?? 0, backoff);
    log(
      `attempt ${failed.length} of ${MAX_ATTEMPTS} failed (${result.label}); retrying in ${wait / 1000} s`,
    );
    await sleep(wait);
    result = await send();
  }

  if (result.kind === "ok") {
    outputs.sha = result.oid;
    outputs.url = result.url;
    outputs.committed = true;
    log(`committed ${result.oid}: ${result.url}`);
    return { outputs };
  }
  if (result.kind === "stale") {
    outputs.stale = true;
    if (failed.length > 0) {
      return {
        outputs,
        error:
          `stale after a transient error: ${failed.join(", ")}, then branch ` +
          `${inputs.branch} no longer pointed to ${expectedHeadOid}. The commit may have landed. ` +
          `Rerun the job: if the commit is there, the rerun finds nothing staged and runs the ` +
          `later steps; if not, it commits again. ` +
          `GitHub said: ${truncate(result.message)}`,
      };
    }
    return {
      outputs,
      error:
        `branch ${inputs.branch} moved since the checkout: it no longer points to ${expectedHeadOid}. ` +
        `Nothing was committed; rerun the job to pick up the new ${inputs.branch}. ` +
        `GitHub said: ${truncate(result.message)}`,
    };
  }
  if (failed.length > 0 && !exhausted) {
    return {
      outputs,
      error:
        `${failed.join(", ")}, then ${result.message}. An earlier attempt may have landed. ` +
        `Rerun the job: if the commit is there, the rerun finds nothing staged and runs the ` +
        `later steps; if not, it commits again.`,
    };
  }
  return { outputs, error: result.message };
}

/** @param {unknown} err */
function errorText(err) {
  const stderr = /** @type {{ stderr?: Buffer }} */ (err)?.stderr;
  const detail = stderr?.length ? `: ${stderr.toString("utf8").trim()}` : "";
  return truncate(`${err instanceof Error ? err.message : String(err)}${detail}`);
}

/** @type {Git} */
export function execGit(args) {
  return execFileSync("git", args, {
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Wire env to `run` and write the outputs.
 * @param {Record<string, string | undefined>} env
 * @param {Partial<Parameters<typeof run>[0]>} [deps]
 * @returns {Promise<number>} the exit code
 */
export async function main(env, deps = {}) {
  const log = deps.log ?? console.log;
  let result;
  try {
    const inputs = readInputs(env);
    result = await run({
      inputs,
      git: execGit,
      fetch: globalThis.fetch,
      log,
      ...deps,
    });
  } catch (err) {
    log(`::error::signed-commit: ${errorText(err)}`);
    return 1;
  }
  if (env["GITHUB_OUTPUT"]) {
    const o = result.outputs;
    const lines = Object.entries(o).map(([k, v]) => `${k}=${v}`);
    appendFileSync(env["GITHUB_OUTPUT"], `${lines.join("\n")}\n`);
  }
  if (result.error) {
    log(`::error::signed-commit: ${result.error}`);
    return 1;
  }
  return 0;
}

// Node resolves symlinks in the main module's URL but not in argv[1], so both
// sides compare as real paths: a checkout reached through a symlink must still run.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(await main(process.env));
}
