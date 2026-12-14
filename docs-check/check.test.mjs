import { expect, test } from "bun:test";
import { sourceRefHits } from "./check.mjs";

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
