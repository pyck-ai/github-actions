#!/usr/bin/env node
// public-check: what a public repository may hold, in every tracked text file.
//
// Plain ESM, Node stdlib only, no build step: it runs as a `node24` JavaScript action on the runner's bundled Node
// and locally as
//   node public-check/check.mjs [path] [--docs-root <dir>] [--public-repo] [--repo <owner/name>] [--public-repos a,b,c]
//                               [--public-skip <path>,...] [--privacy-allow <file>] [--privacy-deny <file>]
//                               [--allow-file <file>] [--json]
// <path> is the tree to read (default `.`): a checkout, or the stripped copy that a public mirror publishes.
// The rules are in public-repo.mjs and privacy.mjs, which a central sweep imports; this file is the CLI around them.
//
// The mode is on when the repository is public: `--public-repo` (input `repo-visibility: public`), else the event
// payload (`GITHUB_EVENT_PATH`: `repository.visibility` public). `--public-repo` is also how the tree of a mirror is
// checked: the job runs in a private repository, the tree is going to a public one. In any other case the run says so
// and passes. With --json the only output is one JSON document on stdout (see README). Exit 0 when nothing is found
// (or the mode is off), 1 when a check finds something, 2 for a bad path or option.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { UsageError } from "../docs-strip/strip.mjs";
import { parsePrivacyAllow, parsePrivacyDeny } from "./privacy.mjs";
import { parseRefAllow, scanRepository } from "./public-repo.mjs";

const csv = (s) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** The options, or `{ exit }` when the arguments end the run early (--help, a bad flag). */
function parseArgs(argv, env, log, error) {
  const defaults = {
    path: ".",
    docsRoot: "docs",
    repoVisibility: "",
    repo: "",
    publicRepos: "",
    publicSkip: "",
    privacyAllow: "",
    privacyDeny: "",
    allowFile: "",
    json: false,
  };
  if (env.GITHUB_ACTIONS === "true") {
    return {
      ...defaults,
      path: env.INPUT_PATH || ".",
      docsRoot: env["INPUT_DOCS-ROOT"] || "docs",
      repoVisibility: env["INPUT_REPO-VISIBILITY"] || "",
      repo: env.INPUT_REPO || "",
      publicRepos: env["INPUT_PUBLIC-REPOS"] || "",
      publicSkip: env["INPUT_PUBLIC-SKIP"] || "",
      privacyAllow: env["INPUT_PRIVACY-ALLOW"] || "",
      privacyDeny: env["INPUT_PRIVACY-DENY"] || "",
      allowFile: env["INPUT_ALLOW-FILE"] || "",
      json: env.INPUT_JSON === "true",
    };
  }
  const opts = { ...defaults };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--docs-root") opts.docsRoot = argv[++i] ?? "";
    else if (a === "--public-repo") opts.repoVisibility = "public";
    else if (a === "--repo") opts.repo = argv[++i] ?? "";
    else if (a === "--public-repos") opts.publicRepos = argv[++i] ?? "";
    else if (a === "--public-skip") opts.publicSkip = argv[++i] ?? "";
    else if (a === "--privacy-allow") opts.privacyAllow = argv[++i] ?? "";
    else if (a === "--privacy-deny") opts.privacyDeny = argv[++i] ?? "";
    else if (a === "--allow-file") opts.allowFile = argv[++i] ?? "";
    else if (a === "--json") opts.json = true;
    else if (a === "-h" || a === "--help") {
      log(
        "usage: node check.mjs [path] [--docs-root <dir>] [--public-repo] [--repo <owner/name>] [--public-repos a,b,c] [--public-skip <path>,...] [--privacy-allow <file>] [--privacy-deny <file>] [--allow-file <file>] [--json]",
      );
      return { exit: 0 };
    } else if (a.startsWith("-")) {
      error(`public-check: unknown option ${a}`);
      return { exit: 2 };
    } else opts.path = a;
  }
  return opts;
}

/** `{ public, forced }`: whether the repository is public, and whether the option said so (not the event payload). */
function visibilityOf(opts, env) {
  const given = opts.repoVisibility.toLowerCase();
  if (given) return { public: given === "public", forced: given === "public" };
  try {
    const repository = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).repository ?? {};
    return {
      public: repository.visibility === "public" || repository.private === false,
      forced: false,
    };
  } catch {
    return { public: false, forced: false };
  }
}

function inputFile(cwd, name, what) {
  const file = resolve(cwd, name);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new UsageError(`${what} "${name}" is not a file`);
  }
  return file;
}

/**
 * Runs public-check. `fetch` is injectable (the GitHub API), so a test needs no network. Returns the exit code.
 * Pure of `process`: arguments, environment, working directory and output are parameters.
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  log = console.log,
  error = console.error,
  fetch = globalThis.fetch,
} = {}) {
  try {
    const opts = parseArgs(argv, env, log, error);
    if ("exit" in opts) return opts.exit;
    const tree = resolve(cwd, opts.path);
    if (!statSync(tree, { throwIfNoEntry: false })?.isDirectory()) {
      throw new UsageError(`not a directory: ${opts.path}`);
    }
    const visibility = visibilityOf(opts, env);
    // The repository named by the job is public by definition only when the job runs in it: a mirror tree is checked
    // from a private repository, whose name would pass for public.
    const self = opts.repo || (visibility.forced ? "" : (env.GITHUB_REPOSITORY ?? ""));
    const out = (line) => {
      if (!opts.json) log(line);
    };
    if (!visibility.public) {
      out("public-check: not a public repository, nothing checked");
      if (opts.json) {
        log(
          JSON.stringify({
            path: opts.path,
            public: false,
            files: 0,
            skipped: [],
            findings: 0,
            checks: [],
          }),
        );
      }
      return 0;
    }
    const allow = parsePrivacyAllow(
      opts.privacyAllow
        ? readFileSync(inputFile(cwd, opts.privacyAllow, "privacy-allow file"), "utf8")
        : "",
    );
    const deny = parsePrivacyDeny(
      opts.privacyDeny
        ? readFileSync(inputFile(cwd, opts.privacyDeny, "privacy-deny file"), "utf8")
        : "",
    );
    const exclude = csv(opts.publicSkip);
    let refAllow = [];
    let refFile = "";
    if (opts.allowFile) {
      const file = inputFile(cwd, opts.allowFile, "allow-file");
      refAllow = parseRefAllow(readFileSync(file, "utf8"), opts.allowFile);
      // The allow file names the references it allows: inside the tree only the repository-name rule skips it.
      const inside = relative(tree, file);
      if (!inside.startsWith("..") && !isAbsolute(inside)) refFile = inside.split(sep).join("/");
    }
    const res = await scanRepository({
      cwd: tree,
      docsRoot: resolve(tree, opts.docsRoot),
      exclude,
      known: csv(opts.publicRepos).map((r) => r.replace(/^pyck-ai\//i, "").toLowerCase()),
      self,
      token: env.INPUT_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || "",
      fetch,
      allow,
      deny,
      refAllow,
      refAllowSource: opts.allowFile,
      refFile,
    });
    if (res.files === 0) {
      if (!opts.json)
        for (const s of res.skipped) log(`public-check: ${s.file} not read: ${s.why}`);
      throw new UsageError(
        `no text file to read below ${opts.path} (an empty folder, or every file skipped): a check that read nothing proves nothing`,
      );
    }
    const total = res.checks.reduce((n, c) => n + c.findings.length, 0);
    if (opts.json) {
      log(
        JSON.stringify({
          path: opts.path,
          public: true,
          files: res.files,
          skipped: res.skipped,
          findings: total,
          checks: res.checks.map((c) => ({ name: c.name, findings: c.findings })),
        }),
      );
      return total ? 1 : 0;
    }
    for (const s of res.skipped) log(`public-check: ${s.file} not read: ${s.why}`);
    for (const c of res.checks) {
      for (const f of c.findings) log(`${f.file}:${f.line}: ${c.name}: ${f.message}`);
      if (c.findings.length) error(`public-check ${c.name}: ${c.bad(c.findings.length)}`);
      else log(`public-check ${c.name}: ${c.ok}`);
    }
    return total ? 1 : 0;
  } catch (err) {
    if (err instanceof UsageError) {
      error(`public-check: ${err.message}`);
      return 2;
    }
    error(err instanceof Error ? (err.stack ?? String(err)) : String(err));
    return 1;
  }
}

// Node resolves symlinks in the main module's URL but not in argv[1], so both
// sides compare as real paths: a checkout reached through a symlink must still run.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(await main());
}
