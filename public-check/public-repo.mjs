// What a public repository may hold: the rules of public-check, as functions that read a directory and return
// findings (`{ file, line, rule, message }`). No output, no exit codes: check.mjs prints them, and a central sweep
// can import this file and call `scanRepository` on any directory.
//
// Plain ESM, Node stdlib only. In a public repository (see README):
//   - below the docs root, every page says `public: true` and is no draft; elsewhere (README.md, AGENTS.md, ...) a
//     file must not say `public: false` or `draft: true`,
//   - no file has an `<!-- internal -->` marker (the strip removes the blocks before the copy is published),
//   - no relative link names a page that is internal in that sense,
//   - no text file names a pyck-ai repository that is not public (a URL, a git remote or a bare `pyck-ai/<name>`),
//     except a Go module path (`isGoModulePath`) and an issue id (`isIssueReference`); checked through the GitHub API, where unknown counts as not
//     public: an offline run names the --public-repos list to pass,
//   - no text file names a host, address or environment of ours that is not public (privacy.mjs),
//   - every file below the docs root that is not Markdown is linked from a public page (else docs-strip deletes it).

import { spawnSync } from "node:child_process";
import {
  lstatSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  UsageError,
  internalBlocks,
  orphanFiles,
  pageFlags,
  relativeLinks,
} from "../docs-strip/strip.mjs";
import { privacyHits } from "./privacy.mjs";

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

const MAX_TEXT_BYTES = 5 * 1024 * 1024;

/**
 * What the file at `abs` is: "text" (a regular file of at most MAX_TEXT_BYTES with no NUL byte in its first 8 KiB),
 * "large", "binary", or "other" (a symlink, a folder, gone).
 */
function fileKind(abs) {
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st?.isFile()) return "other";
  if (st.size > MAX_TEXT_BYTES) return "large";
  const fd = openSync(abs, "r");
  try {
    const head = Buffer.alloc(Math.min(8192, st.size));
    readSync(fd, head, 0, head.length, 0);
    return head.includes(0) ? "binary" : "text";
  } finally {
    closeSync(fd);
  }
}

const SKIP_WHY = {
  large: "larger than 5 MiB",
  binary: "binary file (a NUL byte in the first 8 KiB)",
};

/**
 * The text files of the tree at `cwd`, relative to it, "/" separated, sorted, minus `exclude` (path prefixes). In a git
 * work tree root the files `git add -A` would publish (tracked and untracked, not ignored); elsewhere (no git, or a
 * folder below the root, which git may ignore or leave out) every file below `cwd`, skipping `.git` and
 * `node_modules`. Symlinks, files over 5 MiB and binary files are not read; the last two are pushed to `skipped`
 * as { file, why }, so a caller can say that a file was not read.
 */
export function textFiles(cwd, exclude = [], skipped = []) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd });
  const isRoot =
    top.status === 0 && realpathSync(top.stdout.toString("utf8").trim()) === realpathSync(cwd);
  const ls = isRoot
    ? spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
      })
    : null;
  let files;
  if (ls?.status === 0) files = ls.stdout.toString("utf8").split("\0").filter(Boolean);
  else {
    files = [];
    const walk = (rel) => {
      for (const e of readdirSync(join(cwd, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isSymbolicLink() || e.name === ".git" || e.name === "node_modules") continue;
        if (e.isDirectory()) walk(r);
        else files.push(r);
      }
    };
    walk("");
  }
  return [...new Set(files)]
    .filter((f) => !exclude.some((x) => underPrefix(f, x)))
    .sort()
    .filter((f) => {
      const kind = fileKind(join(cwd, f));
      if (SKIP_WHY[kind]) skipped.push({ file: f, why: SKIP_WHY[kind] });
      return kind === "text";
    });
}

// --------------------------------------------------------------- repository names

// Also `repos/pyck-ai/<name>` (a `gh api` path), `repo:pyck-ai/<name>` (a search query) and `pkg:github/pyck-ai/<name>`
// (a package URL).
const REPO_URL =
  /(?:github\.com[/:]|raw\.githubusercontent\.com\/|api\.github\.com\/repos\/|(?<![\w.-])repos\/|(?<![\w-])repo:|pkg:github\/)pyck-ai\/([A-Za-z0-9._-]+)/gi;
// `pyck-ai/<name>` written bare, in prose, a comment or a `uses:` line. Not after a "/", a word character, ".", "-"
// or "@": `ghcr.io/pyck-ai/image` is an image, `@pyck-ai/pkg` an npm scope, and a URL is read by REPO_URL.
const BARE_REPO = /(?<![\w./@:-])pyck-ai\/([A-Za-z0-9][A-Za-z0-9._-]*)/gi;

// The first path segment of a GitHub URL that is no Go package: `.../<repo>/issues/3` is a link.
const GITHUB_SECTIONS = new Set(
  "issues pull pulls blob tree raw commit commits releases actions wiki compare tags branches discussions projects security settings archive milestone milestones labels packages".split(
    " ",
  ),
);

const GO_FILES = /(?:^|\/)(?:go\.mod|go\.sum|go\.work|go\.work\.sum)$|\.go$|\.(?:tmpl|gotmpl)$/;
// A protoc-generated Go file, whose raw descriptor holds the `go_package` option.
const PB_GO = /\.pb\.go$/;
// What stands before a Go package or module path in a command or a go.mod line.
const GO_COMMAND =
  /(?:\bgo\s+(?:run|get|install|doc|list|build|test|tool|vet|generate)\s+(?:-\S+\s+)*|\b(?:module|require)\s+|=>\s*)$/;

/**
 * TEMPORARY EXEMPTION A (owner-approved), rule `go-module-path`. A Go module or import path
 * (`github.com/pyck-ai/<repo>/<package>`) names a private repository, but the Go tool needs it spelled so, and the
 * public mirror still holds Go code that imports private modules of the monorepo under that name, and generated
 * files (`.bruno`, `.postman`, `.graphql`, `.golangci.toml`, `gqlgen.yml`, `.proto` comments) that carry it in a
 * banner. Until they do not, those paths are no finding. The plan is `replace` directives in go.mod plus a filter
 * on the public mirror; when that lands, delete this function and its one call in `repoRefs`, and a Go module path
 * fails like any other reference to a private repository.
 *
 * Narrow on purpose. The path is exempt only when it is not a URL (no scheme, no `//`, no `www.`, no `git@`: the text
 * before `github.com` does not end in "/", "@", "." or ":", except `Z<byte>` in a `*.pb.go` file, the length byte
 * of a protobuf descriptor, and not after a `://`), outside Go files it also stands at a boundary (the text
 * before is empty or ends in whitespace, a quote, a backtick, "(", "[", "{", "<", "=", "," or ";"), and is no GitHub section
 * (`/blob/...`, `/pull/3`), and then in any file type when
 *   - a package stands below the repository root (`github.com/pyck-ai/<repo>/<package>`), or
 *   - the file is a Go file (`*.go`, go.mod, go.sum, go.work, go.work.sum) or a Go code-generation template
 *     (`*.tmpl`, `*.gotmpl`), the path may then be the repository root, or
 *   - `go run|get|install|doc|list|build|test|tool|vet|generate`, `module`, `require` or `=>` stands before it.
 * A URL (with a scheme) to a private repository is never exempt; a bare `pyck-ai/<repo>` is no module path.
 *
 * `where` is `{ file, before, sub }`: the file name, the text of the line before the match and the path after
 * `github.com/pyck-ai/<repo>` ("" or "/a/b").
 */
export function isGoModulePath({ file, before, sub }) {
  // A URL form (`https://`, `//`, `www.`, `git@`, `git@host:`) is never a module path, in any file. The one
  // exception is the length byte of a `*.pb.go` descriptor, `Z<byte>github.com/...`, which prints as "." "/" ":"
  // or "@" for a length of 46, 47, 58 or 64. A `://` earlier on the line keeps `https://xZ@github.com/...` a URL.
  const descriptor = PB_GO.test(file) && /Z.$/.test(before) && !/:\/\/\S*$/.test(before);
  if (!descriptor && /[/@.:]$/.test(before)) return false;
  // Outside Go files the path stands at a boundary. A Go file may glue it to a character: a protobuf descriptor in
  // a `*.pb.go` writes the `go_package` option behind its length byte (`P\x01Z8github.com/...`, the byte may be
  // "." "/" ":" or "@" too, see above).
  if (!GO_FILES.test(file) && !/(?:^|[\s"'`([{<=,;])$/.test(before)) return false;
  if (GITHUB_SECTIONS.has(sub.split("/")[1] ?? "")) return false;
  return sub !== "" || GO_FILES.test(file) || GO_COMMAND.test(before);
}

/**
 * EXEMPTION C (owner-approved), rule `issue-reference`: an issue id is no secret. `pyck-ai/<repo>#123`
 * and `github.com/pyck-ai/<repo>/issues/123` (with or without a scheme) are no finding. Nothing else is: `/pull/123`,
 * a longer path or a bare `pyck-ai/<repo>` still fail. A bare name is judged by `after`, the text after it on the
 * line; a web URL by `sub`, its path after `github.com/pyck-ai/<repo>` (a trailing "." is the end of a sentence).
 */
export function isIssueReference({ after = "", sub = "" }) {
  return sub === "" ? /^#\d+(?![\w-])/.test(after) : /^\/issues\/\d+\.*$/.test(sub);
}

/**
 * The pyck-ai repositories that the text of one file names: [{ line, repo }], `repo` lowercase. A repository is
 * named by a github.com, raw.githubusercontent.com or api.github.com URL, an ssh remote (`git@github.com:pyck-ai/<repo>`)
 * or a bare `pyck-ai/<name>`; code fences and comments are read like prose, nothing is skipped. A Go module path
 * (`isGoModulePath`) and an issue reference (`isIssueReference`) are left out. `file` picks the file type (Go file)
 * for the first.
 */
export function repoRefs(text, file = "") {
  const out = [];
  text.split(/\r?\n/).forEach((line, n) => {
    const seen = new Set();
    const add = (index, raw, exempt) => {
      const repo = raw
        .replace(/\.git$/i, "")
        .replace(/\.+$/, "")
        .toLowerCase();
      if (!repo || seen.has(index)) return;
      seen.add(index);
      if (exempt) return;
      out.push({ line: n + 1, repo });
    };
    for (const m of line.matchAll(REPO_URL)) {
      // Only a github.com web URL (not an ssh remote, a raw or an API URL) is a module path or an issue link.
      const web = /^github\.com\//i.test(m[0]);
      const sub = web
        ? (/^(?:\/[A-Za-z0-9._~-]+)*/.exec(line.slice(m.index + m[0].length))?.[0] ?? "")
        : "";
      const before = line.slice(0, m.index);
      add(
        m.index,
        m[1],
        web && (isIssueReference({ sub }) || isGoModulePath({ file, before, sub })),
      );
    }
    for (const m of line.matchAll(BARE_REPO)) {
      add(m.index, m[1], isIssueReference({ after: line.slice(m.index + m[0].length) }));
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
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "pyck-ai-public-check" };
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

// ------------------------------------------------------------ the reference allow list

/**
 * TEMPORARY, owner-approved exceptions of named references, from the content of an `allow-file`: one entry per
 * line, `<path> <owner/repo>` (the path relative to the repository root, "/" separated; the reference as the
 * message reports it), `#` starts a comment, blank lines are ignored. An entry exempts that reference in that file,
 * on every line of it, and nothing else. Returns [{ file, repo, line, text }] (`repo` lowercase, without
 * `pyck-ai/`; `line` in the allow file). Throws a UsageError for a line that is not an entry. `source` names the
 * allow file in the error.
 */
export function parseRefAllow(text = "", source = "allow-file") {
  const entries = [];
  text.split(/\r?\n/).forEach((raw, n) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) return;
    const parts = line.split(/\s+/);
    const ref = /^pyck-ai\/([A-Za-z0-9][A-Za-z0-9._-]*)$/i.exec(parts[1] ?? "");
    if (parts.length !== 2 || !ref) {
      throw new UsageError(`${source}:${n + 1}: expected "<path> pyck-ai/<repo>", got "${line}"`);
    }
    entries.push({
      file: parts[0].replace(/^\.\//, ""),
      repo: ref[1].toLowerCase(),
      line: n + 1,
      text: `${parts[0]} pyck-ai/${ref[1]}`,
    });
  });
  return entries;
}

// ------------------------------------------------------------------- the scan

/**
 * Every rule on the tree at `cwd`. Returns `{ files, checks }`: `files` is the number of text files read, `checks` is
 * [{ name, ok, bad, findings }] with `findings` [{ file, line, rule, message }] sorted by file and line (`file`
 * relative to `cwd`, "/" separated). The checks are `public-repo` (pages, markers, links, repository names),
 * `privacy` (hosts, addresses and environment names, in every text file) and, when the docs folder exists,
 * `docs-files` (files that docs-strip would delete).
 *
 * `docsRoot` is the docs folder (absolute), `exclude` path prefixes that are not read, `known` the repositories
 * known to be public (lowercase names), `self` the "owner/name" of the repository checked (public by definition),
 * `allow` and `deny` the results of parsePrivacyAllow and parsePrivacyDeny. `refAllow` is the result of parseRefAllow
 * and `refAllowSource` the name of its file (for the `allow-unused` finding). `refFile` is the allow file when it lies
 * in the tree (relative, "/" separated): it names the references it allows, so only the repository-name rule skips
 * it; every other rule reads it. `fetch` is injectable. `skipped` of the result lists the files not read for their
 * size or content: [{ file, why }].
 */
export async function scanRepository({
  cwd,
  docsRoot,
  exclude = [],
  known = [],
  self = "",
  token = "",
  fetch = globalThis.fetch,
  allow,
  deny = [],
  refAllow = [],
  refAllowSource = "allow-file",
  refFile = "",
}) {
  const pages = [];
  const skipped = [];
  const names = textFiles(cwd, exclude, skipped);
  const cache = new Map();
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

  const repoFindings = [];
  const privacy = [];
  const refs = new Map();
  for (const name of names) {
    const abs = join(cwd, name);
    const text = readFileSync(abs, "utf8");
    if (name.endsWith(".md")) {
      const { md, flags, blocks } = info(abs);
      pages.push(name);
      const bad = internalWhy(abs);
      if (bad) {
        repoFindings.push({
          file: name,
          line: bad.line || 1,
          rule: "page-flag",
          message: `${bad.why} in a public repository (a public repository holds only pages with "public: true" that are no draft: write "public: true", or remove the page)`,
        });
      }
      for (const e of [...flags.errors, ...blocks.errors]) {
        repoFindings.push({ file: name, line: e.line, rule: "page-flag", message: e.message });
      }
      for (const line of blocks.markers) {
        repoFindings.push({
          file: name,
          line,
          rule: "internal-marker",
          message:
            "internal marker in a public repository (the strip removes internal blocks; run docs-strip before this check, or remove the block)",
        });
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
          repoFindings.push({
            file: name,
            line,
            rule: "internal-link",
            message: `link to ${target}, a ${linked.why} (a public repository holds no internal page, nor a reference to one: write plain text)`,
          });
        }
      }
    }
    for (const { line, repo } of name === refFile ? [] : repoRefs(text, name)) {
      if (!refs.has(repo)) refs.set(repo, []);
      refs.get(repo).push({ name, line });
    }
    for (const h of privacyHits(text, allow, deny)) {
      privacy.push({ file: name, line: h.line, rule: "privacy", message: `${h.match} (${h.why})` });
    }
  }

  const used = new Set();
  const selfName = self.toLowerCase();
  const selfRepo = selfName.startsWith("pyck-ai/") ? selfName.slice("pyck-ai/".length) : "";
  for (const [repo, where] of [...refs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (repo === selfRepo || known.includes(repo)) continue;
    const state = await repoVisibility(repo, { token, fetch });
    if (state === "public") continue;
    const unknown = state !== "private";
    const message = unknown
      ? `cannot tell whether pyck-ai/${repo} is public (no answer from the GitHub API; pass the known public repositories with --public-repos a,b,c or the public-repos input)`
      : `pyck-ai/${repo} is not public (the GitHub API finds no public repository of that name; a public repository names no internal resource)`;
    for (const { name, line } of where) {
      // An allow entry is used when its reference would be a finding here; only a `private-repo` finding is exempt.
      const entry = refAllow.find((e) => e.file === name && e.repo === repo);
      if (entry) {
        used.add(entry);
        if (!unknown) continue;
      }
      repoFindings.push({
        file: name,
        line,
        rule: unknown ? "repo-unknown" : "private-repo",
        message,
      });
    }
  }
  for (const e of refAllow) {
    if (used.has(e)) continue;
    repoFindings.push({
      file: refAllowSource,
      line: e.line,
      rule: "allow-unused",
      message: `"${e.text}" allows nothing: ${e.file} holds no reference to pyck-ai/${e.repo} that would be a finding (remove the entry; an allow entry is temporary)`,
    });
  }

  const order = (a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.rule < b.rule ? -1 : 1);
  const checks = [
    {
      name: "public-repo",
      findings: repoFindings.sort(order),
      ok: `${pages.length} pages, no internal page, internal block or private repository named in ${names.length} files`,
      bad: (n) =>
        `${n} finding(s). A public repository holds only pages with "public: true" that are no draft, no <!-- internal --> block, no link to such a page and no reference to a pyck-ai repository that is not public (a Go module path, for now, and an issue id excepted). Fix the line, or pass known public repositories with --public-repos a,b,c.`,
    },
    {
      name: "privacy",
      findings: privacy.sort(order),
      ok: `${names.length} files of a public repository, no finding`,
      bad: (n) =>
        `${n} finding(s). A public repository names no host, address or environment of ours that is not public. Use a placeholder (example.com, <env>), or add a public host to privacy-allow.`,
    },
  ];
  if (docsRoot && statSync(docsRoot, { throwIfNoEntry: false })?.isDirectory()) {
    const docsName = posix(relative(cwd, docsRoot));
    const orphans = orphanFiles(docsRoot)
      .map(({ rel, link }) => ({
        file: posix(relative(cwd, join(docsRoot, rel))),
        line: 1,
        rule: "orphan-file",
        message: link
          ? "symlink below the docs root (docs-strip deletes it from the public copy: remove it)"
          : "file that is not Markdown and that no public page links to (docs-strip deletes it from the public copy: link it from a public page, move it out of the docs folder, or delete it)",
      }))
      .filter((f) => !exclude.some((x) => underPrefix(f.file, x)));
    checks.push({
      name: "docs-files",
      findings: orphans.sort(order),
      ok: `every file below ${docsName}/ that is not Markdown is linked from a public page`,
      bad: (n) =>
        `${n} file(s) below ${docsName}/ that docs-strip would delete. A file that is not Markdown stays in the public copy only when a public page links to it.`,
    });
  }
  return { files: names.length, skipped, checks };
}
