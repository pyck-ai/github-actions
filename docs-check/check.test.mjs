import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, privacyHits, sourceRefHits } from "./check.mjs";

test("docs.pyck.cloud is a public host, also inside a percent-escaped URL", () => {
  const md =
    "[Docs](https://img.shields.io/website?url=https%3A%2F%2Fdocs.pyck.cloud&label=docs)\n[site](https://docs.pyck.cloud)\n";
  expect(privacyHits(md)).toEqual([]);
  expect(privacyHits("see https%3A%2F%2Fdev.pyck.cloud\n").map((h) => h.match)).toEqual([
    "dev.pyck.cloud",
  ]);
});

const matches = (text, file, root) => sourceRefHits(text, file, root).map((h) => [h.line, h.match]);

test("a Go // comment is a hit", () => {
  expect(matches("package a\n// See docs/developers/x.md for why.\nfunc f() {}\n", "a.go")).toEqual(
    [[2, "docs/developers/x.md"]],
  );
});

test("a trailing // comment is a hit and a folder path keeps its slash", () => {
  expect(matches("x := 1 // see docs/internal/\n", "a.go")).toEqual([[1, "docs/internal/"]]);
});

test("a block comment over several lines is a hit on the line of the path", () => {
  const text = "/*\n * Explains the thing.\n * Details: docs/guide/a.md.\n */\nint x;\n";
  expect(matches(text, "a.c")).toEqual([[3, "docs/guide/a.md"]]);
});

test("code after a closed block comment is not read, a second block comment is", () => {
  const text = 'int a; /* x */ f("docs/a.md"); /* docs/b.md */\n';
  expect(matches(text, "a.c")).toEqual([[1, "docs/b.md"]]);
});

test("a # comment in yaml is a hit", () => {
  expect(matches("key: v # mirrors docs/ops/run.md\n", "ci.yaml")).toEqual([
    [1, "docs/ops/run.md"],
  ]);
});

test("a -- comment in sql is a hit", () => {
  expect(matches("select 1; -- docs/db/schema.md\n", "a.sql")).toEqual([[1, "docs/db/schema.md"]]);
});

test("a string literal is not a hit", () => {
  expect(matches('x := "docs/a.md"\n', "a.go")).toEqual([]);
});

test("a URL is not a hit", () => {
  expect(matches("// https://a.com/docs/b\n", "a.go")).toEqual([]);
});

test("a path below another folder is not a hit", () => {
  expect(
    matches("// ~/.pyck/guidelines/docs/git.md\n// ../docs/a.md and my-docs/b.md\n", "a.go"),
  ).toEqual([]);
});

test("a bare docs/ is not a hit, a folder below it is", () => {
  expect(matches("// the docs/ folder, see docs/. And docs/internal/ too\n", "a.go")).toEqual([
    [1, "docs/internal/"],
  ]);
});

test("a glob that starts with a wildcard is not a hit, a partial glob is", () => {
  expect(matches("// docs/*.md and docs/** and docs/workflow*.md\n", "a.go")).toEqual([
    [1, "docs/workflow*.md"],
  ]);
});

test("a glob in a string does not open a block comment", () => {
  const text = 'x := "**/*.md" // see docs/a.md\ny := 1 // see docs/b.md\n';
  expect(matches(text, "a.go")).toEqual([
    [1, "docs/a.md"],
    [2, "docs/b.md"],
  ]);
});

test('a string with an escape and a docs path is not a hit (".tocignore": "docs/\\n")', () => {
  expect(matches('{ ".tocignore": "docs/\\n", "a": "docs/a.md\\"" }\n', "a.ts")).toEqual([]);
});

test("an escaped quote does not end the string, a lone apostrophe is no string", () => {
  expect(matches('x := "a\\" // docs/a.md" // docs/b.md\n', "a.go")).toEqual([[1, "docs/b.md"]]);
  expect(matches("// don't read docs/a.md\n", "a.go")).toEqual([[1, "docs/a.md"]]);
});

test("a # inside a quoted yaml or sh string is not a comment start", () => {
  expect(matches('a: "x # docs/a.md" # docs/b.md\n', "c.yaml")).toEqual([[1, "docs/b.md"]]);
  expect(matches("echo 'a # docs/a.md' # docs/b.md\n", "c.sh")).toEqual([[1, "docs/b.md"]]);
});

test("a Go raw string and a JS template literal span lines", () => {
  const go = "s := `\n// docs/a.md\n/*\n` // docs/b.md\n";
  expect(matches(go, "a.go")).toEqual([[4, "docs/b.md"]]);
  const js = "const s = `a\\`b\n// docs/a.md\n`; // docs/b.md\n";
  expect(matches(js, "a.js")).toEqual([[3, "docs/b.md"]]);
});

test("a backtick is no string in a language without backtick strings", () => {
  expect(matches("a: `x # docs/a.md\n", "c.yaml")).toEqual([[1, "docs/a.md"]]);
});

test("source-refs passes with a note in a folder that is no git work tree", async () => {
  const ws = mkdtempSync(join(tmpdir(), "source-refs-"));
  try {
    mkdirSync(join(ws, "docs"));
    writeFileSync(join(ws, "docs", "a.md"), "---\npublic: true\n---\n# Title\n");
    writeFileSync(join(ws, "a.go"), "// see docs/a.md\n");
    const out = [];
    const status = await main({
      argv: ["docs"],
      env: { GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "pyck-ai/example" },
      cwd: ws,
      lint: () => [],
      log: (l) => out.push(l),
      error: (l) => out.push(l),
    });
    expect(out).toContain("docs-check source-refs: not a git work tree, nothing checked");
    expect(status).toBe(0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a custom docs root is used", () => {
  const text = "// docs/a.md and documentation/b.md\n";
  expect(matches(text, "a.go", "documentation")).toEqual([[1, "documentation/b.md"]]);
});

test("a file type with no comment syntax is not read", () => {
  expect(matches("// docs/a.md\n", "a.json")).toEqual([]);
});

test("Dockerfile, Makefile and dotfiles read # comments", () => {
  for (const f of ["Dockerfile", "svc/Dockerfile.dev", "Makefile", ".env.example", ".gitignore"]) {
    expect(matches("# docs/a.md\n", f)).toEqual([[1, "docs/a.md"]]);
  }
});
