#!/usr/bin/env node
// docs-strip: makes the public copy of a docs tree, in place.
//
// Plain ESM, Node stdlib only, no build step: it runs as a `node24` JavaScript action on the runner's bundled Node
// and locally as
//   node docs-strip/strip.mjs <dir> [--docs-root docs]
// <dir> is the root of the checkout, --docs-root the docs folder below it (default `docs`). Below the docs root it
//   1. deletes every *.md that has no `public: true` front matter line, or has `draft: true`,
//   2. removes the internal blocks (`<!-- internal -->` ... `<!-- /internal -->`, marker lines included) from the
//      pages that stay,
//   3. deletes every file that is not Markdown (a Taskfile, a picture, a symlink) unless a page that stays links to it
//      (a relative link or image, read after step 2: a link inside an internal block does not count),
//   4. deletes the folders left empty.
// Nothing is changed before every page has been read: a malformed flag or marker fails the run with `file:line:`
// messages (file relative to <dir>) and exit code 1. Exit 0 on success, 2 for a bad path or option.
//
// The rules (also imported by docs-check and public-check, which report the same findings without changing anything):
//   - `public: true` / `public: false` and `draft: true` / `draft: false` are one top-level front matter line each,
//     written exactly so (lowercase, no quotes), at most once; any other form is an error. No `public` key: internal.
//   - The `access:` key is retired and an error.
//   - A marker is alone on its line, outside fenced code; markers are balanced and not nested.

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** A bad path or option: the run ends with exit code 2. Shared with docs-check and public-check. */
export class UsageError extends Error {}

// --------------------------------------------------------------------- flags

/** The index of the closing `---` of the front matter in `lines`, or -1 when the page has none. */
function frontMatterEnd(lines) {
  return lines[0] === "---" ? lines.indexOf("---", 1) : -1;
}

/**
 * The page flags of one Markdown file, read as lines like the docs site does: `{ public, draft, errors }`.
 * `public` and `draft` are true only for the exact top-level line `public: true` / `draft: true` (`: false` and a
 * missing key are false); `lines` holds the line of a well-formed key (0 when there is none, so `public: false` is
 * told from a missing key). `errors` is [{ line, message }] for a key written in another form, a key twice and the
 * retired `access:` key.
 */
export function pageFlags(md) {
  const lines = md.split(/\r?\n/);
  const end = frontMatterEnd(lines);
  const flags = { public: false, draft: false, errors: [], lines: { public: 0, draft: 0 } };
  for (const name of ["public", "draft", "access"]) {
    const key = new RegExp(`^["']?${name}["']?\\s*:`, "i");
    const literal = new RegExp(`^${name}: (true|false)$`);
    let first = 0;
    for (let n = 1; n < end; n++) {
      if (!key.test(lines[n])) continue;
      const text = lines[n].trim();
      if (name === "access") {
        flags.errors.push({
          line: n + 1,
          message: `${text} (retired: use \`public: true\` or remove the line)`,
        });
      } else if (first) {
        flags.errors.push({
          line: n + 1,
          message: `${name}: key twice, ${text} (first on line ${first}; write it once)`,
        });
      } else {
        first = n + 1;
        const ok = literal.exec(lines[n]);
        if (ok) {
          flags[name] = ok[1] === "true";
          flags.lines[name] = n + 1;
        } else {
          flags.errors.push({
            line: n + 1,
            message: `${text} (wrong form: write exactly "${name}: true" or "${name}: false", lowercase, no quotes)`,
          });
        }
      }
    }
  }
  flags.errors.sort((a, b) => a.line - b.line);
  // A flag in a wrong form never makes a page public: the run fails anyway.
  if (flags.errors.length) flags.public = false;
  return flags;
}

/** True for a page that the public copy keeps: `public: true` and not `draft: true`. */
export const isPublished = (flags) => flags.public && !flags.draft;

// ----------------------------------------------------------------- fences

/**
 * A reader of fenced code blocks, CommonMark rules, one copy for docs-strip, docs-check and public-check. Call the
 * returned function with each line in order; it is true for a line that opens, closes or sits inside a fence. An
 * opening fence is up to 3 spaces and 3 or more backticks or tildes; the info string of a backtick fence holds no
 * backtick, so "```kubectl get pods``` lists the pods" is inline code, not a fence. A closing fence uses the same
 * character, is at least as long as the opening one and is followed only by spaces or tabs: "```yaml" inside a fence
 * does not close it. An unclosed fence runs to the end of the file.
 */
export function fenceReader() {
  let open = null; // { ch, len }
  return (line) => {
    const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line.replace(/\r$/, ""));
    if (!open) {
      if (!m || (m[1][0] === "`" && m[2].includes("`"))) return false;
      open = { ch: m[1][0], len: m[1].length };
      return true;
    }
    if (m && m[1][0] === open.ch && m[1].length >= open.len && /^[ \t]*$/.test(m[2])) open = null;
    return true;
  };
}

// ------------------------------------------------------------ internal blocks

const MARKER = /<!--\s*\/?\s*internal\s*-->/i;
const MARKER_LINE = /^\s*<!--\s*(\/?)\s*internal\s*-->\s*$/i;

/**
 * The internal blocks of one Markdown file: `{ blocks, markers, errors }`. `blocks` is [{ open, close }], the 1-based
 * lines of the two marker lines; `markers` lists the lines of every marker that stands alone on its line, balanced or
 * not. `errors` is [{ line, message }] for a marker that is not alone on its line, a nested marker,
 * a closing marker with no opening one and an opening marker that is never closed. Fenced code (and the front matter)
 * is not read: a marker there is text.
 */
export function internalBlocks(md) {
  const lines = md.split(/\r?\n/);
  const blocks = [];
  const markers = [];
  const errors = [];
  let open = 0;
  const inFence = fenceReader();
  for (let i = frontMatterEnd(lines) + 1; i < lines.length; i++) {
    if (inFence(lines[i]) || !MARKER.test(lines[i])) continue;
    markers.push(i + 1);
    const alone = MARKER_LINE.exec(lines[i]);
    if (!alone) {
      errors.push({
        line: i + 1,
        message: `${lines[i].trim()} (an internal marker is alone on its line, outside fenced code)`,
      });
    } else if (!alone[1]) {
      if (open) {
        errors.push({
          line: i + 1,
          message: `<!-- internal --> inside the block opened on line ${open} (blocks are not nested)`,
        });
      } else open = i + 1;
    } else if (!open) {
      errors.push({
        line: i + 1,
        message: "<!-- /internal --> with no <!-- internal --> before it",
      });
    } else {
      blocks.push({ open, close: i + 1 });
      open = 0;
    }
  }
  if (open) {
    errors.push({ line: open, message: "<!-- internal --> is never closed by <!-- /internal -->" });
  }
  return { blocks, markers, errors };
}

/** `md` without its internal blocks, marker lines included. Call it on a page whose blocks have no error. */
export function removeInternalBlocks(md) {
  const { blocks } = internalBlocks(md);
  if (!blocks.length) return md;
  const drop = new Set();
  for (const { open, close } of blocks) for (let n = open; n <= close; n++) drop.add(n);
  return md
    .split(/(?<=\n)/)
    .filter((_, i) => !drop.has(i + 1))
    .join("");
}

// ------------------------------------------------------------------- the tree

/**
 * Every *.md below `dir`: [{ rel, link }], `rel` relative to `dir`, "/" separated, sorted. Dot entries are read too
 * (nothing may stay hidden from the stripper). A symlink is listed with `link: true` and never followed.
 */
export function pageFiles(dir, rel = "") {
  const out = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      if (e.name.endsWith(".md")) out.push({ rel: r, link: true });
    } else if (e.isDirectory()) out.push(...pageFiles(dir, r));
    else if (e.name.endsWith(".md")) out.push({ rel: r, link: false });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * The relative links of one Markdown file: [{ line, target }], `target` as written without `#anchor` and `?query`.
 * Inline links, images and reference definitions; fenced and inline code are skipped. Absolute URLs (anything with
 * a scheme, or starting with `//` or `/`) and anchor-only links are left out.
 */
export function relativeLinks(md) {
  const out = [];
  const inFence = fenceReader();
  md.split(/\r?\n/).forEach((text, n) => {
    if (inFence(text)) return;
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

/**
 * Every entry below `dir` that is not a Markdown file and not a folder: [{ rel, link }], `rel` relative to `dir`,
 * "/" separated. A symlink (to a file or a folder) is listed with `link: true` and never followed.
 */
function otherFiles(dir, rel = "") {
  const out = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      if (!e.name.endsWith(".md")) out.push({ rel: r, link: true });
    } else if (e.isDirectory()) out.push(...otherFiles(dir, r));
    else if (!e.name.endsWith(".md")) out.push({ rel: r, link: false });
  }
  return out;
}

/** The files that the page `md` (at the absolute path `abs`, internal blocks already removed) links to, absolute. */
function referencedFiles(abs, md) {
  const out = new Set();
  for (const { target } of relativeLinks(md)) {
    let path = target;
    try {
      path = decodeURIComponent(target);
    } catch {
      // not valid percent-encoding: the target is read as written
    }
    out.add(resolve(dirname(abs), path));
  }
  return out;
}

/**
 * The files below `docsRoot` (absolute) that the public copy does not keep: [{ abs, rel, link }] for every file that
 * is not Markdown and that no public page links to, and every symlink. A page is public when `isPublished` says so;
 * what it links to is read as the public copy shows it, so a link inside an internal block does not count. The strip
 * deletes these files; public-check reports them in a tree that was not stripped.
 */
export function orphanFiles(docsRoot) {
  const referenced = new Set();
  for (const { rel, link } of pageFiles(docsRoot)) {
    if (link) continue;
    const abs = join(docsRoot, rel);
    const md = readFileSync(abs, "utf8");
    if (!isPublished(pageFlags(md))) continue;
    for (const f of referencedFiles(abs, removeInternalBlocks(md))) referenced.add(f);
  }
  return otherFiles(docsRoot)
    .map(({ rel, link }) => ({ abs: join(docsRoot, rel), rel, link }))
    .filter(({ abs, link }) => link || !referenced.has(abs));
}

/** Removes the folders below `dir` that hold nothing, bottom-up (a folder that held only empty folders goes too). */
function removeEmptyFolders(dir) {
  let removed = 0;
  const walk = (abs) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(abs, e.name));
    }
    if (abs !== dir && readdirSync(abs).length === 0) {
      rmdirSync(abs);
      removed++;
    }
  };
  walk(dir);
  return removed;
}

/**
 * Strips the docs tree `docsRoot` (an absolute path) in place. Returns `{ errors }` with [`file:line: message`]
 * lines, `file` relative to `base`, and changes nothing when there is one; else `{ errors: [], kept, deleted,
 * stripped, folders }`.
 */
export function strip({ base, docsRoot }) {
  const errors = [];
  const plan = [];
  for (const { rel, link } of pageFiles(docsRoot)) {
    const abs = join(docsRoot, rel);
    const name = relative(base, abs).split(sep).join("/");
    if (link) {
      plan.push({ abs, action: "delete" });
      continue;
    }
    const md = readFileSync(abs, "utf8");
    const flags = pageFlags(md);
    const found = internalBlocks(md);
    for (const e of [...flags.errors, ...found.errors]) errors.push({ name, ...e });
    if (!isPublished(flags)) plan.push({ abs, action: "delete" });
    else plan.push({ abs, action: found.blocks.length ? "strip" : "keep", md });
  }
  for (const { abs } of orphanFiles(docsRoot)) plan.push({ abs, action: "delete" });
  if (errors.length) {
    errors.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.line - b.line));
    return { errors: errors.map((e) => `${e.name}:${e.line}: ${e.message}`) };
  }
  const result = { errors: [], kept: 0, deleted: 0, stripped: 0, folders: 0 };
  for (const { abs, action, md } of plan) {
    if (action === "delete") {
      rmSync(abs);
      result.deleted++;
    } else {
      result.kept++;
      if (action === "strip") {
        writeFileSync(abs, removeInternalBlocks(md));
        result.stripped++;
      }
    }
  }
  result.folders = removeEmptyFolders(docsRoot);
  return result;
}

// ----------------------------------------------------------------- arguments

function parseArgs(argv, env, log, error) {
  if (env.GITHUB_ACTIONS === "true") {
    return {
      dir: env.INPUT_PATH || ".",
      docsRoot: env["INPUT_DOCS-ROOT"] || "docs",
    };
  }
  const opts = { dir: "", docsRoot: "docs" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--docs-root") opts.docsRoot = argv[++i] ?? "";
    else if (a === "-h" || a === "--help") {
      log("usage: node strip.mjs <dir> [--docs-root <dir>]");
      return { exit: 0 };
    } else if (a.startsWith("-")) {
      error(`docs-strip: unknown option ${a}`);
      return { exit: 2 };
    } else if (opts.dir) {
      error(`docs-strip: more than one directory: ${opts.dir}, ${a}`);
      return { exit: 2 };
    } else opts.dir = a;
  }
  if (!opts.dir) {
    error("docs-strip: no directory given (usage: node strip.mjs <dir> [--docs-root <dir>])");
    return { exit: 2 };
  }
  return opts;
}

// ---------------------------------------------------------------------- main

export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  log = console.log,
  error = console.error,
} = {}) {
  try {
    const opts = parseArgs(argv, env, log, error);
    if ("exit" in opts) return opts.exit;
    const base = resolve(cwd, opts.dir);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) {
      throw new UsageError(`not a directory: ${opts.dir}`);
    }
    const docsRoot = resolve(base, opts.docsRoot);
    const rel = relative(base, docsRoot);
    // Deleting is the point, so the docs root must be a folder inside <dir>: not <dir> itself, not outside it.
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new UsageError(`docs-root ${opts.docsRoot} is not a folder below ${opts.dir}`);
    }
    if (lstatSync(docsRoot, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new UsageError(`docs-root ${opts.docsRoot} is a symlink`);
    }
    if (!existsSync(docsRoot) || !statSync(docsRoot).isDirectory()) {
      throw new UsageError(`docs-root ${opts.docsRoot} is not a folder in ${opts.dir}`);
    }
    // A symlink in the middle of a longer docs-root (`a/docs`, `a` a link) would lead the deletes out of <dir>.
    if (realpathSync(docsRoot) !== join(realpathSync(base), rel)) {
      throw new UsageError(`docs-root ${opts.docsRoot} passes through a symlink`);
    }
    const res = strip({ base, docsRoot });
    if (res.errors.length) {
      for (const line of res.errors) error(line);
      error(
        `docs-strip: ${res.errors.length} finding(s); nothing was changed. A page flag is written exactly "public: true" or "draft: true" (the "access:" key is retired), and every internal marker is alone on its line, balanced and not nested.`,
      );
      return 1;
    }
    log(
      `docs-strip: ${res.kept} pages kept (${res.stripped} with internal blocks removed), ${res.deleted} deleted, ${res.folders} empty folders removed in ${rel}`,
    );
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      error(`docs-strip: ${err.message}`);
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
