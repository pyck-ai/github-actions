import { execFileSync, type ExecFileSyncOptions, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../agent-docs-check/check.mjs";

// Runs agent-docs-check's main() in-process against the fixture trees in
// tests/fixtures/agent-docs-check/<case>/, and starts the real script as a
// child process in the "entry point" block, which also covers the PATH lookup
// of the real git. Agent tools treat a real AGENTS.md, CLAUDE.md or .claude/
// directory as live instructions, so the fixtures store them with a `.fixture`
// suffix. Each run first copies the
// fixture into a temp dir outside any git work tree, stripping the suffix,
// and the check gets a `git` that fails as it does outside a work tree, so it
// takes its directory-walk branch without starting a git process. Tests whose
// subject is git itself (.tocignore, the origin remote) pass a real git, with
// GIT_CEILING_DIRECTORIES set so it never finds a repository above the temp dir.

const root = join(__dirname, "..");
const script = join(root, "agent-docs-check", "check.mjs");
const fixtures = join(__dirname, "fixtures", "agent-docs-check");
const fixtureSuffix = ".fixture";
const tmpBase = join(tmpdir(), "agent-docs-check-tests");

/** Copy a fixture tree to dest, dropping the .fixture suffix from every path segment; symlinks stay verbatim. */
function copyFixture(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, e.name);
    const name = e.name.endsWith(fixtureSuffix) ? e.name.slice(0, -fixtureSuffix.length) : e.name;
    const to = join(dest, name);
    if (e.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
    else if (e.isDirectory()) copyFixture(from, to);
    else copyFileSync(from, to);
  }
}

/**
 * Materialise a fixture into a fresh temp dir, run fn on it, always remove it.
 * The checked root is `<tmp>/<fixture>`: with no git origin the check names the
 * repo under check after the root's basename, so a fixture can refer to itself
 * as `~/.pyck/<fixture>/...` deterministically.
 */
async function withFixture<T>(fixture: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  mkdirSync(tmpBase, { recursive: true });
  const tmp = mkdtempSync(join(tmpBase, "fixture-"));
  try {
    const dir = join(tmp, fixture);
    copyFixture(join(fixtures, fixture), dir);
    return await fn(dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

type Git = (args: string[], options?: ExecFileSyncOptions) => string;

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** What git does in a directory that is not a work tree: rev-parse exits 128. */
const notARepo: Git = () => {
  throw new Error("fatal: not a git repository (or any of the parent directories): .git");
};

/** The installed git, kept from finding a repository above the temp dir. */
const realGit: Git = (args, options) =>
  execFileSync("git", args, {
    ...options,
    encoding: "utf8",
    env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpBase },
  });

/** Only the variables the check reads: the real environment never reaches it. */
const baseEnv = {
  GITHUB_ACTIONS: "",
  HOME: join(tmpBase, "no-home"),
  PYCK_HOME: join(tmpBase, "no-pyck-home"),
};

/** Calls main() in-process; stdout and stderr are the logged lines joined with newlines. */
async function runMain(
  argv: string[],
  env: Record<string, string | undefined> = {},
  git: Git = notARepo,
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const status = await main({
    argv,
    env: { ...baseEnv, ...env },
    cwd: tmpBase,
    git,
    log: (line: string) => out.push(`${line}\n`),
    error: (line: string) => err.push(`${line}\n`),
  });
  return { status, stdout: out.join(""), stderr: err.join("") };
}

/** Starts the real script as a child process. */
function spawnScript(args: string[], env: NodeJS.ProcessEnv = {}): RunResult {
  return spawnSyncScript(script, args, env);
}

/** Starts the script at `path` (the real one, possibly through a symlink) as a child process. */
function spawnSyncScript(path: string, args: string[], env: NodeJS.ProcessEnv = {}): RunResult {
  const res = spawnSync("node", [path, ...args], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "", GIT_CEILING_DIRECTORIES: tmpBase, ...env },
  });
  return { status: res.status as number, stdout: res.stdout, stderr: res.stderr };
}

async function run(
  fixture: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; out: string }> {
  return withFixture(fixture, async (dir) => {
    const res = await runMain([dir, ...args], env);
    return { code: res.status, out: `${res.stdout}${res.stderr}` };
  });
}

async function expectPass(
  fixture: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const { code, out } = await run(fixture, args, env);
  expect(out).toMatch(/0 error\(s\)/);
  expect(code).toBe(0);
}

async function expectFail(
  fixture: string,
  messages: (string | RegExp)[],
  args: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const { code, out } = await run(fixture, args, env);
  expect(code).toBe(1);
  for (const m of messages) {
    if (typeof m === "string") expect(out).toContain(m);
    else expect(out).toMatch(m);
  }
}

describe("agent-docs-check", () => {
  describe("rule 1: no CLAUDE.md", () => {
    it("passes without CLAUDE.md", () => expectPass("claude-md-pass"));
    it("fails on every CLAUDE.md, at any depth", async () => {
      await expectFail("claude-md-fail", [
        /CLAUDE\.md:1: no-claude-md: CLAUDE\.md must not exist; delete it/,
        /sub\/CLAUDE\.md:1: no-claude-md/,
        "2 error(s)",
      ]);
    });
    it("skips a CLAUDE.md under a fixtures/ or testdata/ segment", async () => {
      const base = tmpBase;
      mkdirSync(base, { recursive: true });
      const tmp = mkdtempSync(join(base, "claude-"));
      try {
        writeFileSync(join(tmp, "AGENTS.md"), "# Agents\n");
        for (const d of ["tests/fixtures/x", "pkg/testdata"]) {
          mkdirSync(join(tmp, d), { recursive: true });
          writeFileSync(join(tmp, d, "CLAUDE.md"), "# fixture\n");
        }
        writeFileSync(join(tmp, "CLAUDE.md"), "# real\n");
        const res = await runMain([tmp]);
        const out = `${res.stdout}${res.stderr}`;
        expect(out).toContain("1 error(s)");
        expect(out).toMatch(/\/CLAUDE\.md:1: no-claude-md/);
        expect(out).not.toContain("fixtures");
        expect(out).not.toContain("testdata");
        expect(res.status).toBe(1);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("rule 2: AGENTS.md budget", () => {
    it("passes at the repo limit, root and nested", () => expectPass("agents-budget-pass"));
    it("fails over 60 lines", () =>
      expectFail("agents-budget-lines-fail", ["has 61 lines, limit is 60"]));
    it("fails over 4096 bytes", () =>
      expectFail("agents-budget-bytes-fail", [/is \d+ bytes, limit is 4096/]));
    it("applies the repo limit to nested AGENTS.md", () =>
      expectFail("agents-budget-nested-fail", [
        "pkg/AGENTS.md:61",
        "nested AGENTS.md has 61 lines, limit is 60",
      ]));
    it("passes the central profile at 40 lines", () =>
      expectPass("agents-budget-central-pass", ["--profile", "central"]));
    it("fails the central profile over 40 lines", () =>
      expectFail(
        "agents-budget-central-fail",
        ["has 41 lines, limit is 40", "(central)"],
        ["--profile", "central"],
      ));
    it("fails the central profile over 3072 bytes", () =>
      expectFail(
        "agents-budget-central-bytes-fail",
        [/is \d+ bytes, limit is 3072/],
        ["--profile=central"],
      ));
    it("accepts the same central-failing file under the repo profile", () =>
      expectPass("agents-budget-central-fail"));
    it("warns, without failing, when the root AGENTS.md is missing", async () => {
      const { code, out } = await run("agents-missing-root");
      expect(out).toContain("warning: missing root AGENTS.md");
      expect(out).toContain("0 error(s), 1 warning(s)");
      expect(code).toBe(0);
    });
  });

  describe("rule 3: agent files max 200 lines", () => {
    it("passes at 200 lines (SKILL.md, CODING_STANDARDS.md)", () => expectPass("size-agent-pass"));
    it("has no limit for docs, ADRs or CONTRIBUTING.md", () => expectPass("size-docs-pass"));
    it.each([
      ["size-skill-fail", ".claude/skills/demo/SKILL.md:201"],
      ["size-coding-fail", "pkg/CODING_STANDARDS.md:201"],
    ])("fails over 200 lines: %s", (fixture, where) =>
      expectFail(fixture, [where, "agent-file-size:", "limit is 200"]),
    );
    it("has no limit for a script in a skill dir (201-line .py next to SKILL.md)", async () => {
      const { code, out } = await run("size-script-pass");
      expect(out).not.toContain("agent-file-size");
      expect(code).toBe(0);
    });
    it("has no limit for a generated file (DO NOT EDIT in its first 5 lines)", () =>
      expectPass("size-generated-pass"));
    it("fails the same 201-line file without the DO NOT EDIT marker", () =>
      expectFail("size-generated-fail", [
        ".claude/skills/demo/big.md:201: agent-file-size:",
        "limit is 200",
      ]));
    it("follows a skill-dir symlink, reports the link and names the target", () =>
      expectFail("size-symlink-fail", [
        ".claude/skills/demo/std.md:201: agent-file-size:",
        "(symlink to docs/std.md)",
      ]));
  });

  describe("broken-symlink", () => {
    const base = tmpBase;
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    /** Temp tree (no git) with AGENTS.md, a standard page below the docs folder and the given symlinks (path -> target). */
    async function linkRun(
      links: Record<string, string>,
    ): Promise<{ code: number | null; out: string }> {
      mkdirSync(base, { recursive: true });
      const tmp = mkdtempSync(join(base, "link-"));
      dirs.push(tmp);
      writeFileSync(join(tmp, "AGENTS.md"), "# Agents\n");
      mkdirSync(join(tmp, "docs"));
      writeFileSync(join(tmp, "docs", "std.md"), "# Std\n");
      for (const [rel, target] of Object.entries(links)) {
        mkdirSync(dirname(join(tmp, rel)), { recursive: true });
        symlinkSync(target, join(tmp, rel));
      }
      const res = await runMain([tmp]);
      return { code: res.status, out: `${res.stdout}${res.stderr}` };
    }

    it("errors on a dangling symlink in a skill dir, naming the link and its target", async () => {
      const { code, out } = await linkRun({
        ".claude/skills/demo/std.md": "../../../docs/renamed.md",
      });
      expect(out).toContain(
        ".claude/skills/demo/std.md:1: broken-symlink: .claude/skills/demo/std.md points to ../../../docs/renamed.md, which does not exist",
      );
      expect(out).toContain("1 error(s)");
      expect(code).toBe(1);
    });
    it("errors on a dangling CODING_STANDARDS.md symlink", async () => {
      const { code, out } = await linkRun({ "pkg/CODING_STANDARDS.md": "../docs/gone.md" });
      expect(out).toMatch(/pkg\/CODING_STANDARDS\.md:1: broken-symlink:.*\.\.\/docs\/gone\.md/);
      expect(code).toBe(1);
    });
    it("passes a resolving symlink in a skill dir", async () => {
      const { code, out } = await linkRun({ ".claude/skills/demo/std.md": "../../../docs/std.md" });
      expect(out).not.toContain("broken-symlink");
      expect(code).toBe(0);
    });
    it("skips a dangling symlink outside skill dirs", async () => {
      const { code, out } = await linkRun({ "docs/dangling.md": "nowhere.md" });
      expect(out).not.toContain("broken-symlink");
      expect(out).toContain("0 error(s)");
      expect(code).toBe(0);
    });
  });

  describe("rule 4: managed table of contents region", () => {
    it("passes a visible region", () => expectPass("toc-visible-pass"));
    it("passes a hidden region (frontmatter, inline markdown, fenced ##, ### ignored)", () =>
      expectPass("toc-hidden-pass"));
    it("passes GitHub anchors: duplicates get -1, -2, punctuation dropped, unicode kept", () =>
      expectPass("toc-anchors-pass"));
    it("passes a doc with a single ## heading", () => expectPass("toc-one-h2-pass"));
    it("exempts AGENTS.md, SKILL.md, changelogs, generated files, templates, fixtures", () =>
      expectPass("toc-exempt-pass"));
    it("fails toc-missing with two ## headings and no region", () =>
      expectFail("toc-missing-fail", ["docs/guide.md:1: toc-missing:", '2 "##" headings']));
    it("fails toc-missing for an unclosed hidden region", () =>
      expectFail("toc-unclosed-fail", ["docs/guide.md:3: toc-missing:", "never closed"]));
    it("does not accept a region after the first ## heading (its ## Contents is unmanaged)", () =>
      expectFail("toc-after-h2-fail", ["docs/guide.md:6: toc-unmanaged:"]));
    it("fails toc-stale naming a missing heading", () =>
      expectFail("toc-stale-missing-fail", ["toc-stale:", 'missing: "Gamma"']));
    it("fails toc-stale naming an extra item", () =>
      expectFail("toc-stale-extra-fail", ["toc-stale:", 'extra: "Zeta"']));
    it("fails toc-stale naming an order problem", () =>
      expectFail("toc-stale-order-fail", [
        "toc-stale:",
        'out of order: expected "Alpha" at position 1, found "Beta"',
      ]));
    it("fails toc-stale naming a wrong anchor", () =>
      expectFail("toc-stale-anchor-fail", [
        "toc-stale:",
        'wrong anchor for "Beta": expected #beta, found #bata',
      ]));
    it("fails toc-stale when duplicate headings lack the -1 suffix", () =>
      expectFail("toc-stale-duplicate-fail", [
        "toc-stale:",
        'wrong anchor for "Setup": expected #setup-1, found #setup',
      ]));
    it("fails toc-stale when the region lacks the ## Contents heading", () =>
      expectFail("toc-noheading-fail", [
        "toc-stale:",
        'must start with "## Contents" followed by a blank line',
      ]));
    it("fails toc-stale when no blank line follows ## Contents", () =>
      expectFail("toc-noblank-fail", ["toc-stale:", "followed by a blank line"]));
    it("fails toc-legacy for a leading Contents comment", () =>
      expectFail("toc-legacy-fail", ["docs/guide.md:1: toc-legacy:", "--fix removes it"]));
    it("fails toc-unmanaged for a ## Contents outside the region, even next to a valid one", () =>
      expectFail("toc-unmanaged-with-region-fail", [
        "toc-unmanaged:",
        "outside a managed region",
        "1 error(s)",
      ]));
    it("fails toc-unmanaged for a ## Contents heading, not counted as a section", () =>
      expectFail("toc-unmanaged-fail", [
        "docs/guide.md:3: toc-unmanaged:",
        "replace it with the managed region",
        "1 error(s)",
      ]));
  });

  describe(".tocignore (gitignore syntax and semantics, via git's matcher)", () => {
    const base = tmpBase;
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    /**
     * Copy the tree to a temp dir, write the given files, optionally git init, return reported docs.
     * With git the check runs against checkGit, the real git by default.
     */
    async function tocRun(
      files: Record<string, string>,
      git = true,
      forceAdd: string[] = [],
      checkGit: Git = realGit,
    ): Promise<{ reported: string[]; out: string; code: number | null }> {
      mkdirSync(base, { recursive: true });
      const tmp = mkdtempSync(join(base, "ignore-"));
      dirs.push(tmp);
      copyFixture(join(fixtures, "tocignore-tree"), tmp);
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(tmp, rel)), { recursive: true });
        writeFileSync(join(tmp, rel), text);
      }
      if (git) {
        spawnSync("git", ["-C", tmp, "init", "-q"]);
        if (forceAdd.length) spawnSync("git", ["-C", tmp, "add", "-f", ...forceAdd]);
      }
      const res = await runMain([tmp], {}, git ? checkGit : notARepo);
      const out = `${res.stdout}${res.stderr}`;
      const reported = [...out.matchAll(/^(\S+?):\d+: toc-missing:/gm)]
        .map((m) => m[1].slice(tmp.length + 1))
        .sort();
      return { reported, out, code: res.status };
    }
    const all = [
      "#hash.md",
      "dir/file.md",
      "dirfile/x.md",
      "docs/guide.md",
      "docs/skip-me.md",
      "docs/top.md",
      "pkg/inner/y.md",
      "pkg/inner/z.md",
      "pkg/top.md",
      "src/deep/more/x.md",
      "src/notes.md",
      "top.md",
      "vendor/a.md",
      "vendor/sub/b.md",
    ];

    it("reports every doc without a .tocignore", async () => {
      expect((await tocRun({})).reported).toEqual(all);
    });
    it("handles comments, globs, dir/, anchoring, negation and escapes", async () => {
      const { reported } = await tocRun({
        ".tocignore": [
          "# a comment",
          "",
          "src/",
          "!src/notes.md", // cannot re-include below an excluded directory
          "vendor/**/b.md",
          "/top.md", // anchored: only the top.md at the root, not one in a folder
          "docs/skip-*.md",
          "dir",
          "\\#hash.md", // escaped leading #
          "",
        ].join("\n"),
      });
      expect(reported).toEqual(
        [
          "docs/guide.md",
          "docs/top.md",
          "dirfile/x.md",
          "pkg/inner/y.md",
          "pkg/inner/z.md",
          "pkg/top.md",
          "vendor/a.md",
        ].sort(),
      );
    });
    it("lets a later negation re-include a file whose directory is not excluded", async () => {
      const { reported } = await tocRun({ ".tocignore": "vendor/*.md\n!vendor/a.md\n" });
      expect(reported).toContain("vendor/a.md");
      expect(reported).toContain("vendor/sub/b.md");
    });
    it("applies a trailing / to directories only", async () => {
      // top.md is a file: "top.md/" must not match it, but "dir/" matches the directory.
      const { reported } = await tocRun({ ".tocignore": "top.md/\ndir/\n" });
      expect(reported).toContain("top.md");
      expect(reported).not.toContain("dir/file.md");
      expect(reported).toContain("dirfile/x.md");
    });
    it("reads .tocignore files at any depth, relative to their own directory", async () => {
      const { reported } = await tocRun({
        "pkg/.tocignore": "/top.md\ninner/y.md\n",
        ".tocignore": "",
      });
      expect(reported).not.toContain("pkg/top.md");
      expect(reported).not.toContain("pkg/inner/y.md");
      expect(reported).toContain("pkg/inner/z.md");
      expect(reported).toContain("top.md");
      expect(reported).toContain("docs/top.md");
    });
    it("exits 0 when .tocignore covers every doc, and 1 without it", async () => {
      expect((await tocRun({})).code).toBe(1);
      const { reported, out, code } = await tocRun({ ".tocignore": "*.md\n" });
      expect(reported).toEqual([]);
      expect(out).not.toContain("toc-missing");
      expect(out).toMatch(/0 error\(s\)/);
      expect(code).toBe(0);
    });
    it("warns with git's first stderr line when git ls-files fails, and ignores the exemptions", async () => {
      // A git that fails only the .tocignore listing, as execFileSync reports it.
      const failingGit: Git = (args, options) => {
        if (!args.includes("--exclude-per-directory=.tocignore")) return realGit(args, options);
        throw Object.assign(new Error("Command failed: git ls-files"), {
          status: 128,
          stderr: "fatal: simulated failure\nsecond line\n",
        });
      };
      const { reported, out } = await tocRun({ ".tocignore": "*.md\n" }, true, [], failingGit);
      expect(out).toContain(
        "warning: could not apply .tocignore (git ls-files failed: fatal: simulated failure); exemptions ignored",
      );
      expect(out.match(/could not apply \.tocignore/g)).toHaveLength(1);
      expect(out).not.toContain("second line");
      expect(reported).toEqual(all);
    });
    it("does not mix in .gitignore", async () => {
      // src/notes.md is tracked although .gitignore lists src/: only .tocignore may hide it.
      const { reported } = await tocRun({ ".gitignore": "src/\n", ".tocignore": "docs/\n" }, true, [
        "src/notes.md",
      ]);
      expect(reported).toContain("src/notes.md");
      expect(reported).not.toContain("docs/guide.md");
    });
    it("ignores .tocignore outside a git work tree and warns once", async () => {
      const { reported, out } = await tocRun(
        { ".tocignore": "src/\n", "pkg/.tocignore": "inner/\n" },
        false,
      );
      expect(reported).toContain("src/notes.md");
      expect(out.match(/warning: .tocignore needs a git work tree/g)).toHaveLength(1);
    });
  });

  describe(".linkignore (exempts files from relative-link only, via git's matcher)", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    const brokenLink = "See [gone](./gone/).\n";
    /** Link-checked docs (READMEs, docs/) with a broken relative link and no `##` headings, so only relative-link can report them. */
    const brokenDocs = {
      "content/README.md": brokenLink,
      "content/sub/README.md": brokenLink,
      "docs/c.md": brokenLink,
    };

    /** Write the files to a temp dir, optionally git init, and return the files with relative-link errors. */
    async function linkRun(
      files: Record<string, string>,
      git = true,
      checkGit: Git = realGit,
    ): Promise<{ reported: string[]; out: string; code: number | null }> {
      mkdirSync(tmpBase, { recursive: true });
      const tmp = mkdtempSync(join(tmpBase, "linkignore-"));
      dirs.push(tmp);
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(tmp, rel)), { recursive: true });
        writeFileSync(join(tmp, rel), text);
      }
      if (git) spawnSync("git", ["-C", tmp, "init", "-q"]);
      const res = await runMain([tmp], {}, git ? checkGit : notARepo);
      const out = `${res.stdout}${res.stderr}`;
      const reported = [...out.matchAll(/^(\S+?):\d+: relative-link:/gm)]
        .map((m) => m[1].slice(tmp.length + 1))
        .sort();
      return { reported, out, code: res.status };
    }
    const all = ["content/README.md", "content/sub/README.md", "docs/c.md"];

    it("reports every broken link without a .linkignore", async () => {
      const { reported, code } = await linkRun(brokenDocs);
      expect(reported).toEqual(all);
      expect(code).toBe(1);
    });
    it("reports nothing for a file a .linkignore matches, and still reports the others", async () => {
      const { reported, out, code } = await linkRun({ ...brokenDocs, ".linkignore": "content/\n" });
      expect(reported).toEqual(["docs/c.md"]);
      expect(out).toMatch(/1 error\(s\)/);
      expect(code).toBe(1);
    });
    it("exits 0 when .linkignore covers every file with a broken link", async () => {
      const { reported, out, code } = await linkRun({ ...brokenDocs, ".linkignore": "*.md\n" });
      expect(reported).toEqual([]);
      expect(out).toMatch(/0 error\(s\)/);
      expect(code).toBe(0);
    });
    it("reads .linkignore files at any depth, relative to their own directory", async () => {
      const { reported } = await linkRun({
        ...brokenDocs,
        "content/.linkignore": "/README.md\nsub/\n",
      });
      expect(reported).toEqual(["docs/c.md"]);
      const nested = await linkRun({ ...brokenDocs, "docs/.linkignore": "/README.md\n" });
      expect(nested.reported).toEqual(all); // anchored to docs/, which has no README.md
    });
    it("lets a later negation re-include a file whose directory is not excluded", async () => {
      const { reported } = await linkRun({
        ...brokenDocs,
        ".linkignore": "content/**/README.md\n!content/sub/README.md\n",
      });
      expect(reported).toEqual(["content/sub/README.md", "docs/c.md"]);
    });
    it("does not affect the TOC rules", async () => {
      const toc = "# T\n\n## One\n\ntext\n\n## Two\n\ntext\n";
      const { out } = await linkRun({ "docs/t.md": toc, ".linkignore": "docs/\n" });
      expect(out).toContain("docs/t.md:");
      expect(out).toContain("toc-missing");
    });
    it("is not affected by .tocignore", async () => {
      const { reported } = await linkRun({ ...brokenDocs, ".tocignore": "*.md\n" });
      expect(reported).toEqual(all);
    });
    it("warns with git's first stderr line when git ls-files fails, and ignores the exemptions", async () => {
      const failingGit: Git = (args, options) => {
        if (!args.includes("--exclude-per-directory=.linkignore")) return realGit(args, options);
        throw Object.assign(new Error("Command failed: git ls-files"), {
          status: 128,
          stderr: "fatal: simulated failure\nsecond line\n",
        });
      };
      const { reported, out } = await linkRun(
        { ...brokenDocs, ".linkignore": "*.md\n" },
        true,
        failingGit,
      );
      expect(out).toContain(
        "warning: could not apply .linkignore (git ls-files failed: fatal: simulated failure); exemptions ignored",
      );
      expect(out.match(/could not apply \.linkignore/g)).toHaveLength(1);
      expect(reported).toEqual(all);
    });
    it("ignores .linkignore outside a git work tree and warns once", async () => {
      const { reported, out } = await linkRun(
        { ...brokenDocs, ".linkignore": "content/\n", "docs/.linkignore": "c.md\n" },
        false,
      );
      expect(reported).toEqual(all);
      expect(out.match(/warning: .linkignore needs a git work tree/g)).toHaveLength(1);
    });
  });

  describe("--fix", () => {
    let tmp: string;
    afterEach(() => rmSync(tmp, { recursive: true, force: true }));
    const fixed = (rel: string): string => readFileSync(join(tmp, rel), "utf8");
    async function fixCopy(fixture: string): Promise<{ code: number | null; out: string }> {
      const base = tmpBase;
      mkdirSync(base, { recursive: true });
      tmp = mkdtempSync(join(base, "fix-"));
      copyFixture(join(fixtures, fixture), tmp);
      const res = await runMain([tmp, "--fix"]);
      return { code: res.status, out: `${res.stdout}${res.stderr}` };
    }
    const body = "## Contents\n\n- [Alpha](#alpha)\n- [Beta](#beta)";
    const hidden = `<!-- toc\n${body}\n-->`;

    it("inserts a hidden region after the H1, or at the top without one", async () => {
      const { code, out } = await fixCopy("toc-fix");
      expect(out).toContain(`fixed: ${join(tmp, "docs/h1.md")}`);
      expect(out).toMatch(/0 error\(s\)/);
      expect(code).toBe(0);
      expect(fixed("docs/h1.md")).toBe(`# Missing\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`);
      expect(fixed("docs/frontmatter.md")).toBe(
        `---\ntitle: x\n---\n\n# Front\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`,
      );
      expect(fixed("docs/tight.md")).toBe(
        `# Tight\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`,
      );
      expect(fixed("docs/noh1.md")).toBe(
        `---\ntitle: x\n---\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`,
      );
      expect(fixed("docs/noh1-nofm.md")).toBe(`${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`);
    });

    it("rewrites only the lines between the markers, keeping the spelling", async () => {
      await fixCopy("toc-fix");
      expect(fixed("docs/visible.md")).toBe(
        "# Vis\n\n<!-- toc -->\n## Contents\n\n- [Alpha](#alpha)\n- [Beta](#beta)\n- [Alpha](#alpha-1)\n<!-- /toc -->\n\nIntro.\n\n## Alpha\n\n## `Beta`\n\n## Alpha\n",
      );
      expect(fixed("docs/hidden.md")).toBe(`# Hid\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`);
    });

    it("removes a legacy Contents comment (and one blank line) and adds the region", async () => {
      await fixCopy("toc-fix");
      expect(fixed("docs/legacy.md")).toBe(
        `# Legacy\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`,
      );
      expect(fixed("docs/legacy-multi.md")).toBe(
        `# Legacy\n\n${hidden}\n\nIntro.\n\n## Alpha\n\n## Beta\n`,
      );
    });

    it("is idempotent: a second --fix run changes nothing", async () => {
      await fixCopy("toc-fix");
      const rels = [
        "docs/h1.md",
        "docs/frontmatter.md",
        "docs/tight.md",
        "docs/noh1.md",
        "docs/noh1-nofm.md",
        "docs/visible.md",
        "docs/hidden.md",
        "docs/legacy.md",
        "docs/legacy-multi.md",
      ];
      const first = rels.map(fixed);
      const res = await runMain([tmp, "--fix"]);
      expect(rels.map(fixed)).toEqual(first);
      expect(`${res.stdout}${res.stderr}`).not.toContain("fixed:");
      expect(res.status).toBe(0);
    });

    it("never edits a ## Contents section and still reports it", async () => {
      const before = readFileSync(join(fixtures, "toc-fix-unmanaged/docs/guide.md"), "utf8");
      const { code, out } = await fixCopy("toc-fix-unmanaged");
      expect(fixed("docs/guide.md")).toBe(before);
      expect(out).not.toContain("fixed:");
      expect(out).toContain("toc-unmanaged:");
      expect(code).toBe(1);
    });
  });

  describe("rule 5: skill frontmatter", () => {
    it("passes a valid skill", () => expectPass("skill-frontmatter-pass"));
    it.each([
      ["skill-frontmatter-missing-fail", "needs YAML frontmatter"],
      ["skill-frontmatter-name-mismatch-fail", 'name "other" must equal the directory name "demo"'],
      ["skill-frontmatter-name-claude-fail", 'must not contain "anthropic" or "claude"'],
      ["skill-frontmatter-name-anthropic-fail", 'must not contain "anthropic" or "claude"'],
      ["skill-frontmatter-name-chars-fail", "must match ^[a-z0-9-]{1,64}$"],
      ["skill-frontmatter-desc-empty-fail", "missing or empty description"],
      ["skill-frontmatter-desc-brackets-fail", "description must not contain < or >"],
      ["skill-frontmatter-desc-long-fail", "description is 1025 chars, limit is 1024"],
    ])("fails: %s", (fixture, message) => expectFail(fixture, ["skill-frontmatter:", message]));
    it("checks the frontmatter of a top-level skills/<name>/SKILL.md", () =>
      expectFail("skills-top-name-fail", [
        'skills/demo/SKILL.md:1: skill-frontmatter: name "other" must equal the directory name "demo"',
      ]));
  });

  describe("rule 5b: frontmatter values are valid YAML", () => {
    it.each([
      "frontmatter-yaml-double-pass",
      "frontmatter-yaml-single-pass",
      "frontmatter-yaml-url-pass",
      "frontmatter-yaml-block-pass",
    ])("passes: %s", (fixture) => expectPass(fixture));
    it.each([
      "frontmatter-yaml-colon-fail",
      "frontmatter-yaml-hash-fail",
      "frontmatter-yaml-trailing-colon-fail",
    ])("fails an unquoted scalar: %s", (fixture) =>
      expectFail(fixture, [
        /skills\/demo\/SKILL\.md:3: frontmatter-yaml: the value of "description"/,
        "quote the value",
      ]),
    );
    it("also checks agent files outside skill dirs", () =>
      expectFail("frontmatter-yaml-agent-fail", [
        /agents\/helper\.md:3: frontmatter-yaml: the value of "description"/,
      ]));
  });

  describe("rule 5c: skill-harness", () => {
    const flag = ["--require-skill-harness"];
    it.each([
      "skill-harness-generic-pass",
      "skill-harness-opencode-pass",
      "skill-harness-quoted-double-pass",
      "skill-harness-quoted-single-pass",
    ])("passes with and without the flag: %s", async (fixture) => {
      await expectPass(fixture);
      await expectPass(fixture, flag);
    });
    it("fails an unknown value, with or without the flag", async () => {
      for (const args of [[], flag]) {
        await expectFail(
          "skill-harness-unknown-fail",
          ['skill-harness: metadata.harness is "claude", must be generic or opencode'],
          args,
        );
      }
    });
    it("fails a metadata that is not a map", () =>
      expectFail("skill-harness-nonmap-fail", ["skill-harness: metadata must be a map"]));
    it("does not report a missing tag without the flag", async () => {
      await expectPass("skill-harness-missing");
      await expectPass("skill-harness-metadata-other");
    });
    it.each(["skill-harness-missing", "skill-harness-metadata-other"])(
      "reports a missing tag with --require-skill-harness: %s",
      (fixture) =>
        expectFail(
          fixture,
          [/skills\/demo\/SKILL\.md:1: skill-harness: missing metadata\.harness/, "1 error(s)"],
          flag,
        ),
    );
    it("reads the flag from the require-skill-harness input", async () => {
      const env = { GITHUB_ACTIONS: "true", "INPUT_REQUIRE-SKILL-HARNESS": "true" };
      await withFixture("skill-harness-missing", async (dir) => {
        const res = await runMain([], { ...env, INPUT_PATH: dir });
        expect(`${res.stdout}${res.stderr}`).toContain("skill-harness: missing metadata.harness");
        expect(res.status).toBe(1);
      });
    });
    it("does not check a SKILL.md outside a skill dir", () =>
      expectPass("skill-harness-outside-skill-pass", ["--require-skill-harness"]));
    it("checks a nested value for frontmatter-yaml", () =>
      expectFail("frontmatter-yaml-nested-fail", [
        /skills\/demo\/SKILL\.md:6: frontmatter-yaml: the value of "metadata\.note"/,
      ]));
  });

  describe("rule 6: relative links resolve", () => {
    it("passes for existing targets, ignoring URLs, anchors and code", () =>
      expectPass("links-pass"));
    it("fails a broken link in AGENTS.md", () =>
      expectFail("links-broken-agents-fail", ['AGENTS.md:3: relative-link: "docs/missing.md"']));
    it("fails a broken link in README.md, with the anchor stripped", () =>
      expectFail("links-broken-readme-fail", ['README.md:3: relative-link: "gone/README.md#x"']));
    it("fails a broken link in docs, resolved relative to the file", () =>
      expectFail("links-broken-docs-fail", ['docs/guide.md:3: relative-link: "../nope.md"']));
  });

  describe("rule 7: agent files hold no URLs, human files no raw links", () => {
    it("passes ~/.pyck paths in agent files and blob links in human files (no agent-url in human files)", () =>
      expectPass("link-form-pass"));
    it.each([
      ["link-form-agents-blob-fail", "AGENTS.md:3"],
      ["link-form-skill-blob-fail", ".claude/skills/demo/SKILL.md:8"],
      ["link-form-coding-blob-fail", "CODING_STANDARDS.md:3"],
    ])("fails a blob link in an agent file: %s", (fixture, where) =>
      expectFail(fixture, [
        where,
        "agent-url: agent files contain no URLs; name a local path under ~/.pyck/<repo>/ instead",
      ]),
    );
    it("fails a raw link in an agent file", () =>
      expectFail("agent-url-raw-fail", ["AGENTS.md:3", "agent-url: agent files contain no URLs"]));
    it("fails a plain http URL in an agent file", () =>
      expectFail("agent-url-http-fail", ["AGENTS.md:3", "agent-url: agent files contain no URLs"]));
    it("passes a URL inside inline code or a fence", () => expectPass("agent-url-code-pass"));
    it("reads the fences of a CRLF file: a URL in one passes, a URL after it fails", async () => {
      const { code, out } = await withFixture("agent-url-code-pass", async (dir) => {
        const text =
          "# Agents\n\n```sh\ncurl https://example.com/rules\n```\n\nSee https://example.com/x\n";
        writeFileSync(join(dir, "AGENTS.md"), text.replace(/\n/g, "\r\n"));
        const res = await runMain([dir]);
        return { code: res.status, out: `${res.stdout}${res.stderr}` };
      });
      expect(out).toContain("AGENTS.md:7: agent-url");
      expect(out).not.toContain("AGENTS.md:4:");
      expect(code).toBe(1);
    });
    it("--fix inserts a missing TOC into a CRLF file and keeps its line endings", async () => {
      const lf = "# Guide\n\nIntro.\n\n## Alpha\n\n## Beta\n";
      const { fixedText, out, code } = await withFixture("agent-url-code-pass", async (dir) => {
        mkdirSync(join(dir, "docs"), { recursive: true });
        writeFileSync(join(dir, "docs/guide.md"), lf.replace(/\n/g, "\r\n"));
        const res = await runMain([dir, "--fix"]);
        return {
          fixedText: readFileSync(join(dir, "docs/guide.md"), "utf8"),
          out: `${res.stdout}${res.stderr}`,
          code: res.status,
        };
      });
      expect(out).toContain("guide.md");
      expect(fixedText).toContain("<!-- toc");
      expect(fixedText).toContain("- [Alpha](#alpha)\r\n- [Beta](#beta)");
      expect(fixedText.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
      expect(code).toBe(0);
    });
    it("fails a URL in a non-SKILL.md file of a top-level skills/<name>/ dir", () =>
      expectFail("skills-top-url-fail", [
        "skills/demo/guide.md:3: agent-url: agent files contain no URLs",
      ]));
    it("passes the same URL inside backticks in a top-level skill dir", () =>
      expectPass("skills-top-url-code-pass"));
    it("treats skills/<name>/ without a SKILL.md as a plain directory", () =>
      expectPass("skills-top-nonskill-pass"));
    it.each([
      ["link-form-readme-raw-fail", "README.md:3"],
      ["link-form-docs-raw-fail", "docs/guide.md:3"],
      ["link-form-contributing-raw-fail", "CONTRIBUTING.md:3"],
    ])("fails a raw link in a human file: %s", (fixture, where) =>
      expectFail(fixture, [
        where,
        "link-form: human files",
        "must not link raw.githubusercontent.com",
      ]),
    );
  });

  describe("rule 9: ~/.pyck paths", () => {
    const pyckHome = join(fixtures, "pyck-home");
    it("passes a path into the repo under check that exists", () =>
      expectPass("pyck-path-self-pass"));
    it("fails a path into the repo under check that is missing", () =>
      expectFail("pyck-path-self-fail", [
        "AGENTS.md:3: pyck-path: ~/.pyck/pyck-path-self-fail/missing does not exist",
        "1 error(s)",
      ]));
    it("names the repo under check after the origin remote when there is one", async () => {
      const { code, out } = await withFixture("pyck-path-self-pass", async (dir) => {
        const git = (...a: string[]) =>
          spawnSync("git", ["-C", dir, ...a], { encoding: "utf8", env: { ...process.env } });
        git("init", "-q");
        git("remote", "add", "origin", "git@github.com:acme/renamed-repo.git");
        writeFileSync(join(dir, "AGENTS.md"), "# Agents\n\nSee `~/.pyck/renamed-repo/existing`.\n");
        const res = await runMain([dir], {}, realGit);
        return { code: res.status, out: `${res.stdout}${res.stderr}` };
      });
      expect(out).toContain("0 error(s)");
      expect(code).toBe(0);
    });
    it("warns once per repo that is not installed and checks nothing", async () => {
      const { code, out } = await run("pyck-path-other-warn");
      expect(code).toBe(0);
      expect(out).toContain("0 error(s), 1 warning(s)");
      expect(out).toContain(
        "pyck-path: ~/.pyck/other-repo is not installed here; paths into it were not checked",
      );
      expect(out.match(/is not installed here/g)).toHaveLength(1);
    });
    it("checks a path into another repo under PYCK_HOME", () =>
      expectPass("pyck-path-other-warn", [], { PYCK_HOME: pyckHome }));
    it("fails a missing path into another repo under PYCK_HOME", () =>
      expectFail(
        "pyck-path-other-fail",
        ["AGENTS.md:3: pyck-path: ~/.pyck/other-repo/missing does not exist"],
        [],
        { PYCK_HOME: pyckHome },
      ));
    it("skips a path with a placeholder", () => expectPass("pyck-path-placeholder-pass"));
    it("does not treat a ~/ link target as relative", () => expectPass("pyck-path-self-pass"));
  });

  describe("output modes", () => {
    it("prints workflow annotations in GitHub Actions", async () => {
      const { code, out } = await withFixture("claude-md-fail", async (dir) => {
        const res = await runMain([], {
          GITHUB_ACTIONS: "true",
          INPUT_PATH: dir,
          INPUT_PROFILE: "repo",
          "INPUT_CHECK-URLS": "false",
        });
        return { code: res.status, out: `${res.stdout}${res.stderr}` };
      });
      expect(code).toBe(1);
      expect(out).toContain("::error file=");
      expect(out).toMatch(/CLAUDE\.md,line=1::no-claude-md: /);
    });
  });

  // Starts the real script: the only tests that cover the entry point, the
  // guard that ends the process with main's exit code, and the real git.
  describe("entry point (child process)", () => {
    it("exits 0 and prints the summary on a passing run", async () => {
      await withFixture("claude-md-pass", (dir) => {
        const res = spawnScript([dir]);
        expect(res.stdout).toContain("0 error(s)");
        expect(res.status).toBe(0);
      });
    });
    it("exits 1 and prints the finding on a failing run", async () => {
      await withFixture("claude-md-fail", (dir) => {
        const res = spawnScript([dir]);
        expect(`${res.stdout}${res.stderr}`).toMatch(/CLAUDE\.md:1: no-claude-md/);
        expect(res.status).toBe(1);
      });
    });
    it("prints ::error annotations from the INPUT_* variables in GitHub Actions", async () => {
      await withFixture("claude-md-fail", (dir) => {
        const res = spawnScript([], {
          GITHUB_ACTIONS: "true",
          INPUT_PATH: dir,
          INPUT_PROFILE: "repo",
          "INPUT_CHECK-URLS": "false",
        });
        expect(res.stdout).toMatch(/^::error file=[^,]*CLAUDE\.md,line=1::no-claude-md: /m);
        expect(res.status).toBe(1);
      });
    });
    it("runs the check when started through a symlinked directory", async () => {
      await withFixture("claude-md-fail", (dir) => {
        const link = join(dirname(dir), "linked-checkout");
        symlinkSync(root, link);
        const res = spawnSyncScript(join(link, "agent-docs-check", "check.mjs"), [dir]);
        expect(`${res.stdout}${res.stderr}`).toMatch(/CLAUDE\.md:1: no-claude-md/);
        expect(res.status).toBe(1);
      });
    });
  });

  describe("fixture names", () => {
    const reserved = new Set([
      "AGENTS.md",
      "AGENTS.override.md",
      "CLAUDE.md",
      "CLAUDE.local.md",
      ".claude",
      ".agents",
      ".opencode",
      ".codex",
    ]);

    /** Every path under dir (symlinks listed, not followed) with a segment agent tools would load. */
    function realAgentNames(dir: string): string[] {
      const found: string[] = [];
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (reserved.has(e.name)) found.push(p);
        else if (e.isDirectory()) found.push(...realAgentNames(p));
      }
      return found;
    }

    it("keeps real agent file and directory names out of tests/fixtures/", () => {
      const bad = realAgentNames(join(__dirname, "fixtures"));
      expect(
        bad,
        `these load as real agent files; add a .fixture suffix; the test helper strips it when it copies the fixture:\n${bad.join("\n")}`,
      ).toEqual([]);
    });
  });
});
