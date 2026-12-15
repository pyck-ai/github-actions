// The `public-repo` check of docs-check: what a public repository may hold, in its Markdown files.
//
// Plain ESM, Node stdlib only. Imported by check.mjs (and, through it, by docs-strip's --check-public-repo).
// In a public repository (see README, "The public-repo check"):
//   - below the docs root, every page says `public: true` and is no draft; elsewhere (README.md, AGENTS.md, ...) a
//     file must not say `public: false` or `draft: true`,
//   - no file has an `<!-- internal -->` marker (the strip removes the blocks before the copy is published),
//   - no relative link names a page that is internal in that sense,
//   - no URL names a pyck-ai repository that is not public (checked through the GitHub API; unknown counts as not
//     public: an offline run names the --public-repos list to pass).

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { internalBlocks, pageFlags } from "../docs-strip/strip.mjs";

const posix = (p) => p.split(sep).join("/");

/** True when `file` is `dir` or below it (both absolute). */
function isBelow(dir, file) {
  const rel = relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** `rel` (relative, "/" separated) is `prefix` or below it; the prefix may end in a slash. */
const underPrefix = (rel, prefix) => {
  const p = prefix.replace(/\/+$/, "");
  return rel === p || rel.startsWith(`${p}/`);
};

/**
 * The Markdown files of the repository at `cwd`, relative to it, "/" separated, sorted, minus `exclude` (path
 * prefixes). The files `git ls-files` lists; outside a git work tree every *.md below `cwd`, skipping `.git` and
 * `node_modules`. Symlinks are not read.
 */
export function repoMarkdownFiles(cwd, exclude = []) {
  const ls = spawnSync("git", ["ls-files", "-z", "--", "*.md"], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  let files;
  if (ls.status === 0) files = ls.stdout.toString("utf8").split("\0").filter(Boolean);
  else {
    files = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(cwd, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isSymbolicLink() || e.name === ".git" || e.name === "node_modules") continue;
        if (e.isDirectory()) walk(r);
        else if (e.name.endsWith(".md")) files.push(r);
      }
    };
    walk("");
  }
  return files
    .filter((f) => !exclude.some((x) => underPrefix(f, x)))
    .filter((f) => lstatSync(join(cwd, f), { throwIfNoEntry: false })?.isFile())
    .sort();
}

const REPO_URL =
  /(?:github\.com[/:]|raw\.githubusercontent\.com\/|api\.github\.com\/repos\/)pyck-ai\/([A-Za-z0-9._-]+)/gi;

/** The pyck-ai repositories that `md` names in a URL, code fences included: [{ line, repo }], `repo` lowercase. */
export function repoRefs(md) {
  const out = [];
  md.split(/\r?\n/).forEach((text, n) => {
    for (const m of text.matchAll(REPO_URL)) {
      const repo = m[1]
        .replace(/\.git$/i, "")
        .replace(/\.+$/, "")
        .toLowerCase();
      if (repo) out.push({ line: n + 1, repo });
    }
  });
  return out;
}

/**
 * Whether pyck-ai/`repo` is public: "public", "private" or "unknown". The GitHub API tells (`private` of the repository);
 * with `token` first with it, and without it when the token is refused (401). A 404 means private or absent: both are
 * "private" here. Any other answer, or no answer, is "unknown". `fetch` is injectable; there is no retry.
 */
export async function repoVisibility(repo, { token = "", fetch = globalThis.fetch } = {}) {
  const ask = async (withToken) => {
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "pyck-ai-docs-check" };
    if (withToken) headers.Authorization = `Bearer ${token}`;
    return fetch(`https://api.github.com/repos/pyck-ai/${encodeURIComponent(repo)}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
  };
  try {
    let res = await ask(Boolean(token));
    if (res.status === 401 && token) res = await ask(false);
    if (res.status === 404) return "private";
    if (res.status !== 200) return "unknown";
    const body = await res.json();
    return body.private === false ? "public" : "private";
  } catch {
    return "unknown";
  }
}

/**
 * The public-repo check on the Markdown files of the repository at `cwd`.
 * `docsRoot` is the docs folder (absolute), `known` the repositories known to be public (lowercase names), `self` the
 * "owner/name" of this repository (public by definition), `relativeLinks` check.mjs's link reader (one reader for both
 * checks), `alone` true when the `visibility` check does not run next to this one. Returns `{ found, files }`: `found` is [`file:line: public-repo:
 * ...`] with `file` relative to `cwd`, `files` is [{ name, md }] of every file read, for the privacy check.
 */
export async function checkPublicRepo({
  cwd,
  docsRoot,
  exclude = [],
  known = [],
  self = "",
  token = "",
  fetch = globalThis.fetch,
  relativeLinks,
  alone = false,
}) {
  const found = [];
  const files = [];
  const cache = new Map();
  const docsName = posix(relative(cwd, docsRoot));
  const info = (abs) => {
    if (!cache.has(abs)) {
      const md = readFileSync(abs, "utf8");
      cache.set(abs, { md, flags: pageFlags(md), blocks: internalBlocks(md) });
    }
    return cache.get(abs);
  };
  const inDocs = (abs) => isBelow(docsRoot, abs);
  // Below the docs root a page is public only with `public: true`; elsewhere only an explicit `public: false` or
  // `draft: true` makes a file internal (a README has no front matter and is no internal page for that).
  const internalWhy = (abs) => {
    const { flags } = info(abs);
    if (flags.draft) return { line: flags.lines.draft, why: "draft page" };
    if (flags.lines.public && !flags.public) {
      return { line: flags.lines.public, why: "`public: false` page" };
    }
    if (inDocs(abs) && !flags.public) {
      return { line: flags.lines.public, why: "page without `public: true`" };
    }
    return null;
  };

  const refs = new Map();
  for (const name of repoMarkdownFiles(cwd, exclude)) {
    const abs = join(cwd, name);
    const { md, flags, blocks } = info(abs);
    files.push({ name, md });
    const bad = internalWhy(abs);
    if (bad) {
      found.push(
        `${name}:${bad.line || 1}: public-repo: ${bad.why} in a public repository (a public repository holds only pages with "public: true" that are no draft: write "public: true", or remove the page)`,
      );
    }
    // Below the docs root the `visibility` check already reports these, unless it does not run (`--only`).
    if (!inDocs(abs) || alone) {
      for (const e of [...flags.errors, ...blocks.errors]) {
        found.push(`${name}:${e.line}: public-repo: ${e.message}`);
      }
    }
    for (const line of blocks.markers) {
      found.push(
        `${name}:${line}: public-repo: internal marker in a public repository (the strip removes internal blocks; run docs-strip before this check, or remove the block)`,
      );
    }
    for (const { line, target } of relativeLinks(md)) {
      let path = target;
      try {
        path = decodeURIComponent(target);
      } catch {
        // keep the target as written
      }
      const to = resolve(dirname(abs), path);
      if (!to.endsWith(".md") || !isBelow(cwd, to)) continue;
      if (!statSync(to, { throwIfNoEntry: false })?.isFile()) continue;
      const linked = internalWhy(to);
      if (linked) {
        found.push(
          `${name}:${line}: public-repo: link to ${target}, a ${linked.why} (a public repository holds no internal page, nor a reference to one: write plain text)`,
        );
      }
    }
    for (const { line, repo } of repoRefs(md)) {
      if (!refs.has(repo)) refs.set(repo, []);
      refs.get(repo).push({ name, line });
    }
  }

  const selfName = self.toLowerCase();
  const selfRepo = selfName.startsWith("pyck-ai/") ? selfName.slice("pyck-ai/".length) : "";
  for (const [repo, where] of [...refs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (repo === selfRepo || known.includes(repo)) continue;
    const state = await repoVisibility(repo, { token, fetch });
    if (state === "public") continue;
    const why =
      state === "private"
        ? `pyck-ai/${repo} is not public (the GitHub API finds no public repository of that name; a public repository names no internal resource)`
        : `cannot tell whether pyck-ai/${repo} is public (no answer from the GitHub API; pass the known public repositories with --public-repos a,b,c or the public-repos input)`;
    for (const { name, line } of where) found.push(`${name}:${line}: public-repo: ${why}`);
  }
  found.sort((a, b) => {
    const [fa, la] = a.split(":");
    const [fb, lb] = b.split(":");
    return fa < fb ? -1 : fa > fb ? 1 : Number(la) - Number(lb);
  });
  return { found, files, docsName };
}
