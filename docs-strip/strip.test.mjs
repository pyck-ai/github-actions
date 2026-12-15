import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { internalBlocks, main, pageFlags, removeInternalBlocks } from "./strip.mjs";

const flags = (md) => {
  const { public: p, draft, errors } = pageFlags(md);
  return { public: p, draft, errors: errors.map((e) => `${e.line}: ${e.message}`) };
};

test("public: true and draft: true are read, a missing key is false", () => {
  expect(flags("---\npublic: true\ndraft: true\n---\n")).toEqual({
    public: true,
    draft: true,
    errors: [],
  });
  expect(flags("---\ntitle: x\n---\n")).toEqual({ public: false, draft: false, errors: [] });
  expect(flags("# No front matter\n")).toEqual({ public: false, draft: false, errors: [] });
  expect(flags("---\npublic: false\ndraft: false\n---\n")).toEqual({
    public: false,
    draft: false,
    errors: [],
  });
});

test("any other form is an error and never public", () => {
  for (const line of [
    "Public: true",
    "public: yes",
    'public: "true"',
    "public:true",
    "public: True",
  ]) {
    const r = flags(`---\n${line}\n---\n`);
    expect(r.public).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain("wrong form");
  }
});

test("a key twice is an error", () => {
  const r = flags("---\npublic: true\ndraft: true\npublic: true\n---\n");
  expect(r.errors).toEqual(["4: public: key twice, public: true (first on line 2; write it once)"]);
  expect(r.public).toBe(false);
});

test("the access key is retired", () => {
  expect(flags("---\naccess: public\n---\n").errors).toEqual([
    "2: access: public (retired: use `public: true` or remove the line)",
  ]);
});

test("a flag outside the front matter is no flag", () => {
  expect(flags("# Title\n\npublic: true\n")).toEqual({ public: false, draft: false, errors: [] });
  expect(flags("---\ntitle: x\n---\npublic: true\n").public).toBe(false);
});

test("a block is found, markers in a code fence are text", () => {
  const md = "a\n<!-- internal -->\nb\n<!-- /internal -->\n```\n<!-- internal -->\n```\n";
  expect(internalBlocks(md)).toEqual({
    blocks: [{ open: 2, close: 4 }],
    markers: [2, 4],
    errors: [],
  });
  expect(removeInternalBlocks(md)).toBe("a\n```\n<!-- internal -->\n```\n");
});

test("marker whitespace and a tilde fence", () => {
  const md = "  <!--internal-->  \nx\n\t<!--  /internal  -->\n~~~\n<!-- /internal -->\n~~~\n";
  expect(internalBlocks(md).errors).toEqual([]);
  expect(removeInternalBlocks(md)).toBe("~~~\n<!-- /internal -->\n~~~\n");
});

test("nested, unopened, unclosed and not-alone markers are errors", () => {
  const errors = (md) => internalBlocks(md).errors.map((e) => `${e.line}: ${e.message}`);
  expect(errors("<!-- internal -->\n<!-- internal -->\n<!-- /internal -->\n")[0]).toContain(
    "2: <!-- internal --> inside the block opened on line 1",
  );
  expect(errors("<!-- /internal -->\n")).toEqual([
    "1: <!-- /internal --> with no <!-- internal --> before it",
  ]);
  expect(errors("x\n<!-- internal -->\ny\n")).toEqual([
    "2: <!-- internal --> is never closed by <!-- /internal -->",
  ]);
  expect(errors("a <!-- internal --> b\n")[0]).toContain("an internal marker is alone on its line");
});

test("a block keeps the surrounding blank lines and a CRLF page", () => {
  expect(removeInternalBlocks("a\n\n<!-- internal -->\nb\n<!-- /internal -->\n\nc\n")).toBe(
    "a\n\n\nc\n",
  );
  expect(removeInternalBlocks("a\r\n<!-- internal -->\r\nb\r\n<!-- /internal -->\r\nc\r\n")).toBe(
    "a\r\nc\r\n",
  );
});

function workspace(files) {
  const ws = mkdtempSync(join(tmpdir(), "docs-strip-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, name)), { recursive: true });
    writeFileSync(join(ws, name), text);
  }
  return ws;
}

async function run(ws, argv = [ws], extra = {}) {
  const out = [];
  const err = [];
  const status = await main({
    argv,
    env: {},
    cwd: ws,
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    ...extra,
  });
  return { status, out, err };
}

const PUBLIC = "---\npublic: true\n---\n# Public\n";

test("deletes internal and draft pages, strips blocks, removes empty folders, keeps other files", async () => {
  const ws = workspace({
    "docs/a.md": `${PUBLIC}\n![pic](img/pic.png)\n`,
    "docs/b.md": "---\ntitle: internal\n---\n# B\n",
    "docs/c.md": "---\npublic: true\ndraft: true\n---\n# C\n",
    "docs/d.md":
      "---\npublic: true\n---\nkeep\n<!-- internal -->\nsecret\n<!-- /internal -->\nend\n",
    "docs/internal/e.md": "# no flag\n",
    "docs/internal/deep/f.md": "# no flag\n",
    "docs/internal/pub.md": PUBLIC,
    "docs/img/pic.png": "png",
    "docs/.hidden/g.md": "# no flag\n",
    "other/h.md": "# outside the docs root\n",
  });
  try {
    const { status, out, err } = await run(ws);
    expect(err).toEqual([]);
    expect(status).toBe(0);
    expect(out[0]).toBe(
      "docs-strip: 3 pages kept (1 with internal blocks removed), 5 deleted, 2 empty folders removed in docs",
    );
    expect(readFileSync(join(ws, "docs/d.md"), "utf8")).toBe("---\npublic: true\n---\nkeep\nend\n");
    expect(existsSync(join(ws, "docs/a.md"))).toBe(true);
    expect(existsSync(join(ws, "docs/internal/pub.md"))).toBe(true);
    expect(existsSync(join(ws, "docs/img/pic.png"))).toBe(true);
    for (const gone of ["docs/b.md", "docs/c.md", "docs/internal/e.md", "docs/internal/deep"]) {
      expect(existsSync(join(ws, gone))).toBe(false);
    }
    // Dot entries are read too: nothing stays hidden.
    expect(existsSync(join(ws, "docs/.hidden"))).toBe(false);
    expect(existsSync(join(ws, "other/h.md"))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a file that is not Markdown stays only when a public page links to it", async () => {
  const ws = workspace({
    "docs/a.md": `${PUBLIC}\n![kept](img/kept.png)\n[sheet](files/My%20Sheet.pdf)\n[up](../outside.txt)\n\`\`\`\n![fenced](img/fenced.png)\n\`\`\`\n<!-- internal -->\n![secret](img/secret.png)\n<!-- /internal -->\n`,
    "docs/b.md": "# internal\n\n![from an internal page](img/internal-page.png)\n",
    "docs/internal/adr/Taskfile.yaml": "tasks: {}\n",
    "docs/img/kept.png": "png",
    "docs/img/secret.png": "png",
    "docs/img/internal-page.png": "png",
    "docs/img/fenced.png": "png",
    "docs/files/My Sheet.pdf": "pdf",
    "docs/.hidden/dot.png": "png",
    "outside.txt": "outside the docs root",
  });
  try {
    symlinkSync(join(ws, "outside.txt"), join(ws, "docs/img/link.png"));
    const { status, err } = await run(ws);
    expect(err).toEqual([]);
    expect(status).toBe(0);
    expect(existsSync(join(ws, "docs/img/kept.png"))).toBe(true);
    expect(existsSync(join(ws, "docs/files/My Sheet.pdf"))).toBe(true);
    for (const gone of [
      "docs/internal",
      "docs/img/secret.png",
      "docs/img/internal-page.png",
      "docs/img/fenced.png",
      "docs/img/link.png",
      "docs/.hidden",
    ]) {
      expect(existsSync(join(ws, gone))).toBe(false);
    }
    // Outside the docs root nothing is touched, linked or not.
    expect(existsSync(join(ws, "outside.txt"))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a malformed flag or marker fails with file:line and changes nothing", async () => {
  const ws = workspace({
    "docs/a.md": PUBLIC,
    "docs/b.md": "---\npublic: yes\n---\n",
    "docs/c.md": "---\npublic: true\n---\n<!-- internal -->\nopen\n",
    "docs/d.md": "---\naccess: public\n---\n",
    "docs/e.md": "# internal, would be deleted\n",
  });
  try {
    const { status, err } = await run(ws);
    expect(status).toBe(1);
    expect(err[0]).toStartWith("docs/b.md:2: public: yes (wrong form");
    expect(err[1]).toBe("docs/c.md:4: <!-- internal --> is never closed by <!-- /internal -->");
    expect(err[2]).toBe(
      "docs/d.md:2: access: public (retired: use `public: true` or remove the line)",
    );
    expect(err[3]).toContain("docs-strip: 3 finding(s); nothing was changed");
    for (const f of ["a", "b", "c", "d", "e"])
      expect(existsSync(join(ws, `docs/${f}.md`))).toBe(true);
    expect(readFileSync(join(ws, "docs/c.md"), "utf8")).toContain("open");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a symlinked page is deleted, never followed", async () => {
  const ws = workspace({ "docs/a.md": PUBLIC, "outside.md": PUBLIC });
  try {
    symlinkSync(join(ws, "outside.md"), join(ws, "docs/link.md"));
    expect((await run(ws)).status).toBe(0);
    expect(existsSync(join(ws, "docs/link.md"))).toBe(false);
    expect(existsSync(join(ws, "outside.md"))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("--docs-root and the action inputs pick the docs folder", async () => {
  const ws = workspace({ "site/a.md": "# internal\n", "docs/b.md": "# internal\n" });
  try {
    expect((await run(ws, [ws, "--docs-root", "site"])).status).toBe(0);
    // The docs root itself stays, empty.
    expect(readdirSync(join(ws, "site"))).toEqual([]);
    expect(existsSync(join(ws, "docs/b.md"))).toBe(true);
    const out = [];
    const status = await main({
      argv: [],
      env: { GITHUB_ACTIONS: "true", INPUT_PATH: ".", "INPUT_DOCS-ROOT": "" },
      cwd: ws,
      log: (l) => out.push(l),
      error: (l) => out.push(l),
    });
    expect(status).toBe(0);
    expect(existsSync(join(ws, "docs/b.md"))).toBe(false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a bad path, a docs root outside the directory and an unknown option exit with 2", async () => {
  const ws = workspace({ "docs/a.md": "# internal\n", "x/y.md": "# internal\n" });
  try {
    expect((await run(ws, [join(ws, "nope")])).err[0]).toContain("not a directory");
    expect((await run(ws, [ws, "--docs-root", "nope"])).err[0]).toContain("is not a folder in");
    expect((await run(ws, [ws, "--docs-root", ".."])).err[0]).toContain("is not a folder below");
    expect((await run(ws, [ws, "--docs-root", "."])).err[0]).toContain("is not a folder below");
    expect((await run(ws, [ws, "--bogus"])).err[0]).toBe("docs-strip: unknown option --bogus");
    expect((await run(ws, [])).err[0]).toContain("no directory given");
    for (const argv of [[join(ws, "nope")], [ws, "--docs-root", ".."], [ws, "--bogus"], []]) {
      expect((await run(ws, argv)).status).toBe(2);
    }
    expect(existsSync(join(ws, "docs/a.md"))).toBe(true);
    expect(existsSync(join(ws, "x/y.md"))).toBe(true);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("--check-public-repo runs docs-check's public-repo check on the stripped tree", async () => {
  const ws = workspace({
    "docs/a.md": "---\npublic: true\n---\nkeep\n<!-- internal -->\nsecret\n<!-- /internal -->\n",
    "docs/b.md": "# internal\n",
  });
  try {
    const calls = [];
    const check = async (opts) => {
      calls.push(opts);
      // At this point the tree is already stripped.
      expect(existsSync(join(ws, "docs/b.md"))).toBe(false);
      return 0;
    };
    const res = await run(ws, [ws, "--check-public-repo", "--public-repos", "a,b"], { check });
    expect(res.status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual([
      "--only",
      "public-repo",
      "--docs-root",
      "docs",
      "--public-repos",
      "a,b",
    ]);
    expect(calls[0].cwd).toBe(ws);
    expect(calls[0].env.GITHUB_REPOSITORY).toBe("");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("--check-public-repo returns the check's status, and does not run when the strip fails", async () => {
  const ws = workspace({ "docs/a.md": PUBLIC });
  try {
    const failing = await run(ws, [ws, "--check-public-repo"], { check: async () => 1 });
    expect(failing.status).toBe(1);
    expect(failing.err.join("\n")).toContain("not fit for a public repository");
    let ran = false;
    writeFileSync(join(ws, "docs/bad.md"), "---\npublic: yes\n---\n");
    const broken = await run(ws, [ws, "--check-public-repo"], {
      check: async () => ((ran = true), 0),
    });
    expect(broken.status).toBe(1);
    expect(ran).toBe(false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("without --check-public-repo the check is not loaded", async () => {
  const ws = workspace({ "docs/a.md": PUBLIC });
  try {
    let ran = false;
    const res = await run(ws, [ws], { check: async () => ((ran = true), 0) });
    expect(res.status).toBe(0);
    expect(ran).toBe(false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("pageFlags tells public: false from a missing key, and internalBlocks lists every marker", () => {
  expect(pageFlags("---\npublic: false\n---\n").lines).toEqual({ public: 2, draft: 0 });
  expect(pageFlags("---\ntitle: x\n---\n").lines).toEqual({ public: 0, draft: 0 });
  expect(internalBlocks("a\n<!-- /internal -->\n<!-- internal -->\n").markers).toEqual([2, 3]);
});
