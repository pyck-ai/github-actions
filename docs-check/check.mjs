#!/usr/bin/env node
// docs-check: seven checks on a docs folder.
//
// Plain ESM, Node stdlib only, no build step: it runs as a `node24` JavaScript
// action on the runner's bundled Node and locally as
//   node docs-check/check.mjs [path] [--extra-words <file>] [--markdownlint-config <file>] [--repo <owner/name>]
//                             [--docs-root <dir>] [--privacy-allow <file>] [--privacy-deny <file>]
// run from the root of the repository (self-links resolves paths against it).
// The checks (the first two adapted from pyck-ai/docs-poc at 9ec8c73, directory mode):
//   headings          sentence case for every heading, the frontmatter `title` and the link texts of SUMMARY.md
//   guideline-links   no link to pyck-ai/guidelines
//   self-links        no github.com URL of a file or folder of the repository itself: a relative link instead
//   markdownlint      markdownlint-cli2 on the folder's Markdown, through the first of: `bunx` on PATH,
//                     the npx bundled with the Node running this script, `npx` on PATH (see lintCommand)
//   access            docs are public by default: every page below --docs-root says `access: internal` when it sits
//                     below a folder named `internal` and `access: public` everywhere else, and a public page has
//                     no relative link to an internal page
//   privacy           no private host, address or environment name in a public page (see the README)
//   source-refs       no comment in a tracked source file points into --docs-root (see the README)
// The first four read the same files: the folder's *.md, skipping dot entries, symlinks, folders named `internal` and
// files named AGENTS.md or CLAUDE.md (agent instructions, not pages).
// access reads every *.md below --docs-root, folders named `internal` included (the other skips still apply).
// privacy reads the pages below --docs-root that the access check treats as public: the same files as the first four.
// Exit 0 when nothing is found, 1 when a check finds something, 2 for a bad path or option.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MARKDOWNLINT_VERSION = "0.23.1";
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG = join(here, "markdownlint-cli2.yaml");
const BUNDLED_WORDS = join(here, "heading-words.txt");

/** A bad path, file or option: the run ends with exit code 2. */
class UsageError extends Error {}

// ----------------------------------------------------------------- the files

// Agent instructions, not pages: no check reads them.
const AGENT_FILES = new Set(["AGENTS.md", "CLAUDE.md"]);

/** The Markdown files below `dir`, relative to `dir`, sorted; folders named `internal` only when `withInternal`. */
function markdownFiles(dir, rel = "", withInternal = false) {
  const files = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (withInternal || e.name !== "internal") files.push(...markdownFiles(dir, r, withInternal));
    } else if (e.name.endsWith(".md") && !AGENT_FILES.has(e.name)) files.push(r);
  }
  return files.sort();
}

// ------------------------------------------------------------------ headings

const CODE = "\u0000";
// A code span becomes the NUL placeholder, which `trim` must keep at the edges of a word.
const trim = (w) =>
  // eslint-disable-next-line no-control-regex
  w.replace(/^[^\p{L}\p{N}\u0000]+|[^\p{L}\p{N}\u0000]+$/gu, "").replace(/['’]s$/, "");

/** One phrase per line (words separated by spaces); `#` starts a comment. */
export function parseAllow(text) {
  const phrases = [];
  for (const line of text.split(/\r?\n/)) {
    const words = line
      .replace(/(^|\s)#.*$/, "")
      .trim()
      .split(/\s+/)
      .map(trim)
      .filter(Boolean);
    if (words.length) phrases.push(words);
  }
  return phrases;
}

/** The capitalised words of a heading that are neither first nor exempt and not covered by the allow list. */
export function violations(text, allow = []) {
  const plain = text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/`[^`]*`/g, CODE)
    // Quoted text is a message or label copied word for word from the app, so it keeps its own capitals.
    .replace(/"[^"]*"|“[^”]*”/g, CODE)
    .replace(/<[^>]+>/g, " ")
    .replace(/\{#[^}]*\}\s*$/, "")
    .replace(/\\([_*])/g, "$1");
  const raw = plain.split(/\s+/).filter(Boolean);
  const tokens = raw.map(trim);
  // A word is "first" after leading numbers such as "1." in "1. Set up the tenant".
  const first = tokens.findIndex((t) => /\p{L}/u.test(t));
  const covered = new Set();
  for (let i = 0; i < tokens.length; i++) {
    for (const phrase of allow) {
      if (phrase.every((w, k) => tokens[i + k] === w)) phrase.forEach((_, k) => covered.add(i + k));
    }
  }
  const singles = new Set(allow.filter((p) => p.length === 1).map((p) => p[0]));
  const out = [];
  tokens.forEach((token, i) => {
    if (i < first || token === CODE) return;
    if (i > 0 && raw[i - 1].endsWith(":")) return;
    token.split("-").forEach((part, k) => {
      if (i === first && k === 0) return;
      if (!/^\p{Lu}\p{Ll}/u.test(part) || /\p{Lu}/u.test(part.slice(1))) return;
      if (covered.has(i) || singles.has(token) || singles.has(part)) return;
      out.push(part);
    });
  });
  return out;
}

/** Headings and the frontmatter title of one Markdown file: [{ line, text }]. */
export function entries(md) {
  const out = [];
  const lines = md.split(/\r?\n/);
  let i = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      for (let n = 1; n < end; n++) {
        const m = lines[n].match(/^title:\s*(.*?)\s*$/);
        if (m) out.push({ line: n + 1, text: m[1].replace(/^(["'])(.*)\1$/, "$2") });
      }
      i = end + 1;
    }
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const f = lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const h = lines[i].match(/^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/);
    if (h && h[1]) out.push({ line: i + 1, text: h[1] });
  }
  return out;
}

/** The link texts of SUMMARY.md: [{ line, text }]. */
export function summaryLabels(md) {
  const out = [];
  md.split(/\r?\n/).forEach((line, n) => {
    const m = line.match(/^\s*\*\s+\[([^\]]+)\]\(([^)]+\.md)\)/);
    if (m) out.push({ line: n + 1, text: m[1] });
  });
  return out;
}

function checkHeadings(dir, files, allow) {
  const found = [];
  let read = 0;
  for (const file of files) {
    const md = readFileSync(join(dir, file), "utf8");
    for (const e of file === "SUMMARY.md" ? summaryLabels(md) : entries(md)) {
      read++;
      for (const word of violations(e.text, allow)) {
        found.push(`${file}:${e.line}: ${e.text}  (word: ${word})`);
      }
    }
  }
  return { found, read };
}

// ----------------------------------------------------------- guideline links

// The repository name must end there: pyck-ai/guidelines-foo is another repository.
export const GUIDELINE_PATTERN =
  /(?:github(?:usercontent)?\.com[/:](?:repos\/)?pyck-ai\/guidelines|pyck-ai\.github\.io\/guidelines|\.pyck\/guidelines)(?![\w-])/gi;

/** The guideline links of one Markdown file, code fences included: [{ line, match }]. */
export function guidelineHits(md) {
  const out = [];
  md.split(/\r?\n/).forEach((text, n) => {
    for (const m of text.matchAll(GUIDELINE_PATTERN)) out.push({ line: n + 1, match: m[0] });
  });
  return out;
}

function checkGuidelineLinks(dir, files) {
  return files.flatMap((file) =>
    guidelineHits(readFileSync(join(dir, file), "utf8")).map(
      (h) => `${file}:${h.line}: ${h.match}`,
    ),
  );
}

// ---------------------------------------------------------------- self links

/**
 * The repository the docs live in, as "owner/name": GITHUB_REPOSITORY in GitHub Actions, else --repo, else the
 * `origin` remote of the checkout at `cwd`. null when none of them names one.
 */
function repositoryOf(opts, env, cwd) {
  if (opts.repo) return opts.repo;
  if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
  const res = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8" });
  const m =
    res.status === 0 && res.stdout.trim().match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The links of one Markdown file to a file or folder of its own repository: [{ line, url, rel }], `rel` the relative
 * link to write instead. Fenced and inline code are skipped: a URL there is an example, not a link. A blob URL always
 * names a file. A tree URL names a folder only when some split of its rest into a ref and a path is a folder of the
 * repository at `root`, so a link to a branch (tree/u/someone/topic) stays. The ref may contain "/", so for the path
 * the first split that exists is taken, else the one after the first segment.
 */
export function selfLinks(md, { repo, file, root }) {
  const url = new RegExp(
    `https?://github\\.com/${escapeRe(repo)}(?![\\w.-])/(blob|tree)/([^\\s)"'<>\`#?]+)(?:\\?[^\\s)"'<>\`#]*)?(#[^\\s)"'<>\`]*)?`,
    "gi",
  );
  const out = [];
  let fence = null;
  md.split(/\r?\n/).forEach((text, n) => {
    const f = text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return;
    }
    if (fence) return;
    const plain = text.replace(/`+[^`]*`+/g, (s) => " ".repeat(s.length));
    for (const m of plain.matchAll(url)) {
      const [, kind, rest, anchor = ""] = m;
      const segments = rest.replace(/\/$/, "").split("/");
      const splits = [];
      for (let k = 1; k < segments.length; k++) splits.push(segments.slice(k).join("/"));
      const isKind = (p) => {
        const st = statSync(join(root, p), { throwIfNoEntry: false });
        return kind.toLowerCase() === "blob" ? st?.isFile() : st?.isDirectory();
      };
      const target = splits.find(isKind);
      if (kind.toLowerCase() === "tree" && target === undefined) continue;
      const path = target ?? splits[0];
      if (path === undefined) continue;
      const from = dirname(file);
      let rel = relative(from, path).split(sep).join("/") || ".";
      if (kind.toLowerCase() === "tree") rel += "/";
      out.push({ line: n + 1, url: m[0], rel: rel + anchor });
    }
  });
  return out;
}

function checkSelfLinks(dir, files, repo, root) {
  const prefix = relative(root, dir);
  return files.flatMap((file) =>
    selfLinks(readFileSync(join(dir, file), "utf8"), {
      repo,
      file: join(prefix, file),
      root,
    }).map((h) => `${file}:${h.line}: ${h.url}  (write: ${h.rel})`),
  );
}

// -------------------------------------------------------------------- access

const ACCESS_KEY = /^["']?access["']?\s*:/i;
const ACCESS_LINE = /^access: (public|internal)$/;

/**
 * The `access` key of one Markdown file's front matter, read as lines like the docs site does: `{ value, errors }`.
 * `value` is "public" or "internal" when the key is written exactly as one top-level line `access: public` or
 * `access: internal`, else null. `errors` is [{ line, twice, text }] for a top-level line that names the key in another
 * form (a capital letter, quotes, another value) and, with `twice` the line of the first one, for a second key line;
 * empty when the key is missing.
 */
export function accessKey(md) {
  const lines = md.split(/\r?\n/);
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const errors = [];
  let value = null;
  let first = 0;
  for (let n = 1; n < end; n++) {
    if (!ACCESS_KEY.test(lines[n])) continue;
    if (first) {
      errors.push({ line: n + 1, twice: first, text: lines[n].trim() });
      continue;
    }
    first = n + 1;
    const ok = ACCESS_LINE.exec(lines[n]);
    if (ok) value = ok[1];
    else errors.push({ line: n + 1, twice: 0, text: lines[n].trim() });
  }
  return { value: errors.length ? null : value, errors };
}

/**
 * The relative links of one Markdown file: [{ line, target }], `target` as written without `#anchor` and `?query`.
 * Inline links, images and reference definitions; fenced and inline code are skipped. Absolute URLs (anything with
 * a scheme, or starting with `//` or `/`) and anchor-only links are left out.
 */
export function relativeLinks(md) {
  const out = [];
  let fence = null;
  md.split(/\r?\n/).forEach((text, n) => {
    const f = text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      return;
    }
    if (fence) return;
    const plain = text.replace(/`+[^`]*`+/g, (s) => " ".repeat(s.length));
    const raw = [...plain.matchAll(/\]\(\s*(<[^>]*>|[^\s)]*)/g)].map((m) => m[1]);
    const def = plain.match(/^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/);
    if (def) raw.push(def[1]);
    for (const r of raw) {
      const target = r.replace(/^<|>$/g, "").replace(/[#?].*$/, "");
      if (!target || /^([a-z][a-z0-9+.-]*:|\/)/i.test(target)) continue;
      out.push({ line: n + 1, target });
    }
  });
  return out;
}

/** True when `file` is `dir` or below it (both absolute). */
function isBelow(dir, file) {
  const rel = relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const posix = (p) => p.split(sep).join("/");

/** True when the path (relative to the docs root, "/" separated) sits below a folder named `internal`. */
const inInternalFolder = (rel) => rel.split("/").slice(0, -1).includes("internal");

/**
 * The access check: every page below `docsRoot` (a SUMMARY.md excepted) says `access: internal` when it sits below a
 * folder named `internal` and `access: public` everywhere else, and a public page links to no file below such a folder.
 * File names are relative to `docsRoot`. `{ found, pages, publicPages }`.
 */
function checkAccess({ docsRoot }) {
  const found = [];
  let pages = 0;
  let publicPages = 0;
  for (const rel of markdownFiles(docsRoot, "", true)) {
    if (rel.split("/").pop() === "SUMMARY.md") continue;
    const abs = join(docsRoot, rel);
    const isPublic = !inInternalFolder(rel);
    const name = rel;
    const want = isPublic ? "public" : "internal";
    const md = readFileSync(abs, "utf8");
    pages++;
    if (isPublic) publicPages++;
    const { value, errors } = accessKey(md);
    for (const e of errors) {
      found.push(
        e.twice
          ? `${name}:${e.line}: access: key twice, ${e.text} (first on line ${e.twice}; write it once)`
          : `${name}:${e.line}: ${e.text} (wrong form: write exactly "access: ${want}", lowercase, no quotes)`,
      );
    }
    if (!errors.length && value === null) {
      found.push(`${name}:1: access: missing (write "access: ${want}" in the front matter)`);
    } else if (value && value !== want) {
      const line = md.split(/\r?\n/).findIndex((l) => ACCESS_LINE.test(l)) + 1;
      found.push(
        isPublic
          ? `${name}:${line}: access: internal outside an internal/ folder, so it is published (move the page into an internal/ folder, or write "access: public")`
          : `${name}:${line}: access: public below an internal/ folder, so it is not published (move the page out of internal/, or write "access: internal")`,
      );
    }
    if (!isPublic) continue;
    for (const { line, target } of relativeLinks(md)) {
      let path = target;
      try {
        path = decodeURIComponent(target);
      } catch {
        // keep the target as written
      }
      const to = resolve(dirname(abs), path);
      if (!isBelow(docsRoot, to) || !inInternalFolder(posix(relative(docsRoot, to)))) continue;
      if (!statSync(to, { throwIfNoEntry: false })?.isFile()) continue;
      found.push(
        `${name}:${line}: access: link to ${target}, an internal page (not published; write plain text instead)`,
      );
    }
  }
  return { found, pages, publicPages };
}

// ------------------------------------------------------------------- privacy

// Our domains. A host below one of them must be on the allow list; the bare domain itself passes (the company name).
const OWN_DOMAIN = /(?:^|\.)(pyck\.(?:cloud|dev|ai|io))$/i;
// Public hosts and addresses, lowercase. The `privacy-allow` file adds to them.
const PUBLIC_HOSTS = [
  "docs.pyck.cloud",
  "eu.pyck.cloud",
  "ips.pyck.cloud",
  "barcodes.pyck.cloud",
  "demo.pyck.cloud",
  "_pyck.pyck.cloud",
  "debug.pyck.cloud",
];
const PUBLIC_EMAILS = ["support@pyck.io", "hello@pyck.ai"];
// Error domains of our services (google.rpc.ErrorInfo): `api.pyck.ai` and one label in front of it.
const ERROR_DOMAIN = /^(?:[a-z0-9-]+\.)?api\.pyck\.ai$/;
// A first label that names an environment.
const ENV_LABEL = /^(?:dev|test|staging|nonprod)$/i;
const HOST_NAME = /(?<![\w.-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)/g;
// Names that reveal only the scheme of our environments and clusters, not a real one.
const ENV_PATTERNS = [
  {
    re: /(?<![\w-])pyck-(?:dev|test|prod|demo|nonprod|staging)(?![A-Za-z0-9_])(?:-[A-Za-z0-9-]*[A-Za-z0-9])?/gi,
    what: "environment name pattern pyck-<dev|test|prod|demo|nonprod|staging>",
  },
  { re: /(?<![\w-])[\w-]*nonprod[\w-]*/gi, what: "environment name pattern *nonprod*" },
  {
    // Lowercase only: "EU-wide" is prose. Cloud region codes such as eu-west-1 are no cluster names.
    re: /(?<![\w-])eu-(?!(?:north|south|east|west|central)-\d+(?![\w-]))[a-z0-9-]*[a-z0-9](?![\w-])/g,
    what: "cluster or region name pattern eu-*",
  },
];

/**
 * The allow lists of the privacy check: `{ hosts, emails, names }`, lowercase sets. Built in: PUBLIC_HOSTS and
 * PUBLIC_EMAILS; `text` is the content of a `privacy-allow` file, one entry per line (a line with "@" is an address,
 * a line with "." a host, any other line a name that ENV_PATTERNS would flag), `#` starts a comment.
 */
export function parsePrivacyAllow(text = "") {
  const hosts = new Set(PUBLIC_HOSTS);
  const emails = new Set(PUBLIC_EMAILS);
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const entry = line
      .replace(/(^|\s)#.*$/, "")
      .trim()
      .toLowerCase();
    if (!entry) continue;
    (entry.includes("@") ? emails : entry.includes(".") ? hosts : names).add(entry);
  }
  return { hosts, emails, names };
}

const escapeWord = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The deny list of the privacy check from the content of a `privacy-deny` file: one word or `/regex/` per line, `#`
 * starts a comment. Returns [{ source, re }]; every entry matches as a whole word (not inside a longer word or
 * hyphenated name), case-insensitive. Throws a UsageError for a regex that does not compile.
 */
export function parsePrivacyDeny(text = "") {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const entry = line.replace(/(^|\s)#.*$/, "").trim();
    if (!entry) continue;
    const isRegex = entry.length > 2 && entry.startsWith("/") && entry.endsWith("/");
    const body = isRegex ? entry.slice(1, -1) : escapeWord(entry);
    try {
      out.push({ source: entry, re: new RegExp(`(?<![\\w-])(?:${body})(?![\\w-])`, "gi") });
    } catch (err) {
      throw new UsageError(`privacy-deny entry ${entry} is not a regex: ${err.message}`);
    }
  }
  return out;
}

const PLACEHOLDER_FIX = "Use a placeholder, move the detail to an internal page";

/**
 * The private names in one Markdown file, every line read (code, links and front matter included):
 * [{ line, match, why }]. `allow` is parsePrivacyAllow's result, `deny` parsePrivacyDeny's.
 */
export function privacyHits(md, allow = parsePrivacyAllow(), deny = []) {
  const out = [];
  md.split(/\r?\n/).forEach((original, n) => {
    const spans = [];
    const add = (index, match, why) => {
      const end = index + match.length;
      if (spans.some(([s, e]) => index < e && end > s)) return;
      spans.push([index, end]);
      out.push({ line: n + 1, match, why });
    };
    // An address at our domains is judged as a whole, so its host part is not reported again.
    let text = original;
    for (const m of original.matchAll(EMAIL)) {
      const domain = OWN_DOMAIN.exec(m[1])?.[1];
      if (!domain) continue;
      text = text.slice(0, m.index) + " ".repeat(m[0].length) + text.slice(m.index + m[0].length);
      if (allow.emails.has(m[0].toLowerCase())) continue;
      add(
        m.index,
        m[0],
        `email address at ${domain.toLowerCase()} is not on the allow list. ${PLACEHOLDER_FIX} (an address such as user@example.com), or add a public address to privacy-allow`,
      );
    }
    for (const m of text.matchAll(HOST_NAME)) {
      const name = m[0].toLowerCase();
      // A name ending in .localhost is no host of ours, so it never matches OWN_DOMAIN.
      const own = OWN_DOMAIN.exec(name);
      if (!own || name === own[1] || allow.hosts.has(name) || ERROR_DOMAIN.test(name)) continue;
      const env = ENV_LABEL.test(name.split(".")[0])
        ? `; a ${name.split(".")[0]}. sub-domain names an environment`
        : "";
      add(
        m.index,
        m[0],
        `host under ${own[1]} is not on the allow list${env}. ${PLACEHOLDER_FIX} (a host such as example.com), or add a public host to privacy-allow`,
      );
    }
    for (const { re, what } of ENV_PATTERNS) {
      for (const m of text.matchAll(re)) {
        if (allow.names.has(m[0].toLowerCase())) continue;
        add(
          m.index,
          m[0],
          `${what}, which names a private environment or cluster. ${PLACEHOLDER_FIX} (<env>, <cluster>)`,
        );
      }
    }
    for (const { source, re } of deny) {
      for (const m of text.matchAll(re)) {
        add(
          m.index,
          m[0],
          `on the repo's privacy-deny list (${source}). ${PLACEHOLDER_FIX}, or remove the entry if it is public`,
        );
      }
    }
  });
  return out;
}

/** The privacy check: every public page below `docsRoot` (not below a folder named `internal`). */
function checkPrivacy({ docsRoot, allow, deny }) {
  const found = [];
  let pages = 0;
  for (const rel of markdownFiles(docsRoot)) {
    pages++;
    for (const h of privacyHits(readFileSync(join(docsRoot, rel), "utf8"), allow, deny)) {
      found.push(`${rel}:${h.line}: privacy: ${h.match} (${h.why})`);
    }
  }
  return { found, pages };
}

// --------------------------------------------------------------- source-refs

// `backtick`: a backtick string that may span lines; "raw" has no escapes (Go), "escaped" has backslash escapes (JS).
const C_COMMENTS = { line: "//", block: ["/*", "*/"], backtick: null };
const GO_COMMENTS = { ...C_COMMENTS, backtick: "raw" };
const JS_COMMENTS = { ...C_COMMENTS, backtick: "escaped" };
const HASH_COMMENTS = { line: "#", block: null, backtick: null };
const SQL_COMMENTS = { line: "--", block: ["/*", "*/"], backtick: null };
const COMMENTS_BY_EXTENSION = new Map([
  ...["go", "gobra"].map((e) => [e, GO_COMMENTS]),
  ...["js", "mjs", "cjs", "ts", "tsx", "jsx"].map((e) => [e, JS_COMMENTS]),
  ...["java", "kt", "swift", "rs", "c", "h", "cc", "cpp", "proto"].map((e) => [e, C_COMMENTS]),
  ...[
    "graphql",
    "gql",
    "sh",
    "bash",
    "zsh",
    "py",
    "rb",
    "yaml",
    "yml",
    "toml",
    "tf",
    "hcl",
    "mk",
    "env",
    "dockerfile",
  ].map((e) => [e, HASH_COMMENTS]),
  ["sql", SQL_COMMENTS],
]);
// Files known by name: Dockerfile and Dockerfile.*, Makefile, .env and .env.*, the *ignore dotfiles, .gitattributes.
const HASH_NAMES =
  /^(?:Dockerfile(?:\..+)?|Containerfile|Makefile|GNUmakefile|\.env(?:\..+)?|\.envrc|\.?[\w.-]*ignore|\.gitattributes|\.editorconfig)$/;

/** The comment markers of a file by its name, or null when its type has no known comment syntax. */
export function commentSyntax(file) {
  const base = file.slice(file.lastIndexOf("/") + 1);
  if (HASH_NAMES.test(base)) return HASH_COMMENTS;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? (COMMENTS_BY_EXTENSION.get(base.slice(dot + 1).toLowerCase()) ?? null) : null;
}

/** The index of the first `quote` in `s` from `from` that no backslash escapes, or -1. */
function closingQuote(s, quote, from, escapes = true) {
  for (let i = from; i < s.length; i++) {
    if (escapes && s[i] === "\\") i++;
    else if (s[i] === quote) return i;
  }
  return -1;
}

/**
 * The comment text of `text` by line: [{ line, text }]; a block comment gives one entry per line it covers.
 * Text inside a string literal is skipped before a comment marker is looked for: "..." and '...' with backslash
 * escapes on one line (a quote with no closing quote on its line is an ordinary character, as in `don't` or a Rust
 * lifetime), and where `syntax.backtick` is set a `...` string that may span lines.
 */
function commentTexts(text, syntax) {
  const out = [];
  let inBlock = false;
  let inBacktick = false;
  text.split(/\r?\n/).forEach((raw, n) => {
    let i = 0;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf(syntax.block[1], i);
        out.push({ line: n + 1, text: end < 0 ? raw.slice(i) : raw.slice(i, end) });
        if (end < 0) return;
        i = end + syntax.block[1].length;
        inBlock = false;
      } else if (inBacktick) {
        const end = closingQuote(raw, "`", i, syntax.backtick === "escaped");
        if (end < 0) return;
        i = end + 1;
        inBacktick = false;
      } else if (raw.startsWith(syntax.line, i)) {
        out.push({ line: n + 1, text: raw.slice(i + syntax.line.length) });
        return;
      } else if (syntax.block && raw.startsWith(syntax.block[0], i)) {
        i += syntax.block[0].length;
        inBlock = true;
      } else if (raw[i] === '"' || raw[i] === "'") {
        const end = closingQuote(raw, raw[i], i + 1);
        i = end < 0 ? i + 1 : end + 1;
      } else if (raw[i] === "`" && syntax.backtick) {
        i++;
        inBacktick = true;
      } else i++;
    }
  });
  return out;
}

/**
 * The comments of one source file that point into the docs folder: [{ line, match }]. `file` picks the comment
 * syntax (a type with none gives []), `docsRoot` is the docs folder relative to the repository root. A match is a
 * path that starts with `<docsRoot>/` and is not preceded by a letter, digit, `_`, `.`, `-` or `/`, so a URL or a
 * path below another folder is no finding. A bare `<docsRoot>/` and a glob whose first segment is only a wildcard
 * (`<docsRoot>/*.md`) name the folder, not a page, and are no finding. Only comment text is read; see the README
 * for what that misses.
 */
export function sourceRefHits(text, file, docsRoot = "docs") {
  const syntax = commentSyntax(file);
  if (!syntax || !docsRoot) return [];
  // At least one more character after the slash, and not a wildcard first: `docs/` and `docs/*.md` name the folder.
  const re = new RegExp(
    `(?<![A-Za-z0-9_.\\-/])${escapeWord(docsRoot)}/[^\\s"'\`<>)\\]*][^\\s"'\`<>)\\]]*`,
    "g",
  );
  const out = [];
  for (const { line, text: comment } of commentTexts(text, syntax)) {
    for (const m of comment.matchAll(re)) {
      const match = m[0].replace(/[.,;:!?]+$/, "");
      if (match.length > docsRoot.length + 1) out.push({ line, match });
    }
  }
  return out;
}

/** The source-refs check: every tracked file of the repository at `cwd` outside `docsRoot` with a known comment syntax. */
function checkSourceRefs({ cwd, docsRoot }) {
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd, maxBuffer: 256 * 1024 * 1024 });
  // Exit code 128 is "not a git work tree": there are no tracked files to read, so the check has nothing to do.
  if (ls.status === 128) return { found: [], read: 0, noRepo: true };
  if (ls.error || ls.status !== 0) {
    throw new UsageError(
      `git ls-files failed in ${cwd}: ${ls.error?.message ?? ls.stderr.toString().trim()}`,
    );
  }
  const found = [];
  let read = 0;
  for (const file of ls.stdout.toString("utf8").split("\0").filter(Boolean)) {
    if (file.startsWith(`${docsRoot}/`) || !commentSyntax(file)) continue;
    const full = join(cwd, file);
    // A symlink, a submodule or a file deleted from the work tree is not read.
    if (!lstatSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    const data = readFileSync(full);
    if (data.subarray(0, 8192).includes(0)) continue;
    read++;
    for (const h of sourceRefHits(data.toString("utf8"), file, docsRoot)) {
      found.push(
        `${file}:${h.line}: comment points at ${h.match} (say it in the comment itself, or let the page name this file; see README)`,
      );
    }
  }
  return { found, read };
}

// -------------------------------------------------------------- markdownlint

// `<file>:<line>[:<column>] error <rule> <description>`, on stderr.
const LINT_LINE = /^(.+?):(\d+)(?::\d+)? (?:error|warning) (.*)$/;

const MARKDOWNLINT_SPEC = `markdownlint-cli2@${MARKDOWNLINT_VERSION}`;

/** True for a regular file the process may execute. */
function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * How to start the pinned markdownlint-cli2: `{ cmd, args, tried }`, where `args` come before
 * the tool's own arguments and `tried` names the options looked at, for the error message.
 * The order:
 *   1. `bunx` on PATH.
 *   2. The npx of the Node running this script (the runner's own Node for a `node24` action ships
 *      npm). Its `npx-cli.js` has a `#!/usr/bin/env node` shebang, which would pick whatever `node`
 *      is first on PATH (bun on pyck's runner image), so it runs as `execPath npx-cli.js`.
 *   3. `npx` on PATH.
 * The lookups are parameters so a test can check the order without a file system.
 */
export function lintCommand({
  execPath = process.execPath,
  pathEnv = process.env.PATH ?? "",
  exists = isExecutable,
  realpath = realpathSync,
} = {}) {
  const tried = [];
  const bunx = pathEnv
    .split(delimiter)
    .filter(Boolean)
    .map((d) => join(d, "bunx"))
    .find((f) => exists(f));
  if (bunx) return { cmd: bunx, args: [MARKDOWNLINT_SPEC], tried };
  tried.push("bunx on PATH: not found");

  const bundled = join(dirname(execPath), "npx");
  if (exists(bundled)) {
    const cli = realpath(bundled);
    if (cli.endsWith(".js"))
      return { cmd: execPath, args: [cli, "--yes", MARKDOWNLINT_SPEC], tried };
    tried.push(`npx next to ${execPath}: ${cli} is not a JavaScript file`);
  } else tried.push(`npx next to ${execPath}: not found`);

  tried.push("npx on PATH");
  return { cmd: "npx", args: ["--yes", MARKDOWNLINT_SPEC], tried };
}

/**
 * Runs markdownlint-cli2 on `files` (relative to `dir`) and returns the findings as
 * `file:line: <rule> <description>` lines. Throws when it does not run: exit code 2
 * (bad config, crash) or no way to start it (see lintCommand). The pinned version is
 * downloaded on first use.
 */
function defaultLint({ dir, files, config }) {
  const { cmd, args: runner, tried } = lintCommand();
  const args = [
    ...runner,
    "--config",
    config,
    // A leading colon names a literal path, so a file name is never read as a glob.
    ...files.map((f) => `:${f}`),
  ];
  const res = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    throw new Error(
      `markdownlint-cli2 did not run: ${res.error.message} (started ${cmd}; tried: ${tried.join("; ")})`,
    );
  }
  const found = [];
  for (const raw of res.stderr.split(/\r?\n/)) {
    const m = LINT_LINE.exec(raw);
    if (m) found.push(`${m[1]}:${m[2]}: ${m[3]}`);
  }
  if (res.status !== 0 && found.length === 0) {
    throw new Error(`markdownlint-cli2 exited ${res.status}:\n${res.stderr}${res.stdout}`);
  }
  return found;
}

// ----------------------------------------------------------------- arguments

/** The options, or `{ exit }` when the arguments end the run early (--help, a bad flag). */
function parseArgs(argv, env, log, error) {
  if (env.GITHUB_ACTIONS === "true") {
    return {
      path: env.INPUT_PATH || "docs",
      extraWords: env["INPUT_EXTRA-WORDS"] || "",
      markdownlintConfig: env["INPUT_MARKDOWNLINT-CONFIG"] || "",
      repo: "",
      docsRoot: env["INPUT_DOCS-ROOT"] || "docs",
      privacyAllow: env["INPUT_PRIVACY-ALLOW"] || "",
      privacyDeny: env["INPUT_PRIVACY-DENY"] || "",
    };
  }
  const opts = {
    path: "docs",
    extraWords: "",
    markdownlintConfig: "",
    repo: "",
    docsRoot: "docs",
    privacyAllow: "",
    privacyDeny: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--extra-words") opts.extraWords = argv[++i] ?? "";
    else if (a === "--markdownlint-config") opts.markdownlintConfig = argv[++i] ?? "";
    else if (a === "--repo") opts.repo = argv[++i] ?? "";
    else if (a === "--docs-root") opts.docsRoot = argv[++i] ?? "";
    else if (a === "--privacy-allow") opts.privacyAllow = argv[++i] ?? "";
    else if (a === "--privacy-deny") opts.privacyDeny = argv[++i] ?? "";
    else if (a === "-h" || a === "--help") {
      log(
        "usage: node check.mjs [path] [--extra-words <file>] [--markdownlint-config <file>] [--repo <owner/name>] [--docs-root <dir>] [--privacy-allow <file>] [--privacy-deny <file>]",
      );
      return { exit: 0 };
    } else if (a.startsWith("-")) {
      error(`docs-check: unknown option ${a}`);
      return { exit: 2 };
    } else opts.path = a;
  }
  return opts;
}

// ---------------------------------------------------------------------- main

/** `lint` is injectable so tests need not start a process; it has defaultLint's signature. */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  log = console.log,
  error = console.error,
  lint = defaultLint,
} = {}) {
  try {
    return run(argv, env, cwd, log, error, lint);
  } catch (err) {
    if (err instanceof UsageError) {
      error(`docs-check: ${err.message}`);
      return 2;
    }
    error(err instanceof Error ? (err.stack ?? String(err)) : String(err));
    return 1;
  }
}

function inputFile(cwd, name, what) {
  const file = resolve(cwd, name);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new UsageError(`${what} "${name}" is not a file`);
  }
  return file;
}

function run(argv, env, cwd, log, error, lint) {
  const opts = parseArgs(argv, env, log, error);
  if ("exit" in opts) return opts.exit;
  const dir = resolve(cwd, opts.path);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new UsageError(`not a directory: ${opts.path}`);
  }
  const files = markdownFiles(dir);
  if (files.length === 0) throw new UsageError(`no Markdown file to check in ${opts.path}`);
  const extra = opts.extraWords
    ? readFileSync(inputFile(cwd, opts.extraWords, "extra-words file"), "utf8")
    : "";
  const config = opts.markdownlintConfig
    ? inputFile(cwd, opts.markdownlintConfig, "markdownlint-config file")
    : DEFAULT_CONFIG;
  const allow = parseAllow(`${readFileSync(BUNDLED_WORDS, "utf8")}\n${extra}`);
  const privacyAllow = parsePrivacyAllow(
    opts.privacyAllow
      ? readFileSync(inputFile(cwd, opts.privacyAllow, "privacy-allow file"), "utf8")
      : "",
  );
  const privacyDeny = parsePrivacyDeny(
    opts.privacyDeny
      ? readFileSync(inputFile(cwd, opts.privacyDeny, "privacy-deny file"), "utf8")
      : "",
  );
  const repo = repositoryOf(opts, env, cwd);
  if (!repo)
    throw new UsageError(
      "cannot tell the repository: no GITHUB_REPOSITORY, no --repo and no github.com origin remote",
    );

  const headings = checkHeadings(dir, files, allow);
  const checks = [
    {
      name: "headings",
      found: headings.found,
      ok: `all ${headings.read} headings, titles and labels are in sentence case`,
      bad: (n) =>
        `${n} word(s) in headings, titles or labels are not in sentence case. Use a lowercase first letter, or add a proper noun to the extra-words file.`,
    },
    {
      name: "guideline-links",
      found: checkGuidelineLinks(dir, files),
      ok: `no link to the company guidelines in ${files.length} pages`,
      bad: (n) =>
        `${n} link(s) to the company guidelines. They bind pyck contributors and employees, not customers: remove the link.`,
    },
    {
      name: "self-links",
      found: checkSelfLinks(dir, files, repo, cwd),
      ok: `no github.com link to a file of ${repo} in ${files.length} pages`,
      bad: (n) =>
        `${n} github.com link(s) to a file of ${repo} itself. Write the relative link shown instead: it works when the docs are read in the repository and survives a rename; the docs site turns it into its own URL.`,
    },
    {
      name: "markdownlint",
      found: lint({ dir, files, config }),
      ok: `markdownlint ${MARKDOWNLINT_VERSION}: no finding in ${files.length} files`,
      bad: (n) => `${n} markdownlint finding(s).`,
    },
  ];
  const docsRoot = resolve(cwd, opts.docsRoot);
  if (!statSync(docsRoot, { throwIfNoEntry: false })?.isDirectory()) {
    checks.push({ name: "access", found: [], ok: "no docs folder, nothing checked" });
    checks.push({ name: "privacy", found: [], ok: "no docs folder, nothing checked" });
    checks.push({ name: "source-refs", found: [], ok: "no docs folder, nothing checked" });
  } else {
    const access = checkAccess({ docsRoot });
    checks.push({
      name: "access",
      found: access.found,
      ok: `${access.pages} pages, ${access.publicPages} public, ${access.pages - access.publicPages} internal, no finding`,
      bad: (n) =>
        `${n} finding(s). Every page below ${opts.docsRoot} says "access: internal" below a folder named internal and "access: public" elsewhere, and a public page links only to public pages.`,
    });
    const privacy = checkPrivacy({ docsRoot, allow: privacyAllow, deny: privacyDeny });
    checks.push({
      name: "privacy",
      found: privacy.found,
      ok: `${privacy.pages} pages, no finding`,
      bad: (n) =>
        `${n} finding(s). Public pages name no host, address or environment of ours that is not public. Use a placeholder (example.com, <env>), move the detail to a page below internal/, or add a public host to privacy-allow.`,
    });
    // The docs folder as git names it: relative to the repository root, forward slashes, no trailing slash.
    const docsName = relative(cwd, docsRoot).split(sep).join("/");
    const refs = checkSourceRefs({ cwd, docsRoot: docsName });
    checks.push({
      name: "source-refs",
      found: refs.found,
      ok: refs.noRepo
        ? "not a git work tree, nothing checked"
        : `${refs.read} files read, no comment points into ${docsName}/`,
      bad: (n) =>
        `${n} comment(s) point into ${docsName}/. Source comments do not point into the docs folder: pages move and the pointer goes stale. Say it in the comment itself, or let the page name the source file as a code-font path from the repository root.`,
    });
  }
  let failed = false;
  for (const c of checks) {
    for (const line of c.found) log(line);
    if (c.found.length) {
      failed = true;
      error(`docs-check ${c.name}: ${c.bad(c.found.length)}`);
    } else log(`docs-check ${c.name}: ${c.ok}`);
  }
  return failed ? 1 : 0;
}

// Node resolves symlinks in the main module's URL but not in argv[1], so both
// sides compare as real paths: a checkout reached through a symlink must still run.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(await main());
}
