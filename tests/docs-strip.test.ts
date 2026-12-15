import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { internalBlocks, main, pageFlags, removeInternalBlocks } from "../docs-strip/strip.mjs";

// The detailed cases are in docs-strip/strip.test.mjs (bun test); these run under `npm test` and start the real
// script once, the way a workflow does.

const script = join(__dirname, "..", "docs-strip", "strip.mjs");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const ws = mkdtempSync(join(tmpdir(), "docs-strip-tests-"));
  dirs.push(ws);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(ws, name, ".."), { recursive: true });
    writeFileSync(join(ws, name), text);
  }
  return ws;
}

describe("docs-strip", () => {
  it("reads the page flags and the internal blocks", () => {
    expect(pageFlags("---\npublic: true\n---\n")).toMatchObject({ public: true, draft: false });
    expect(pageFlags("---\naccess: public\n---\n").errors).toHaveLength(1);
    const md = "a\n<!-- internal -->\nb\n<!-- /internal -->\nc\n";
    expect(internalBlocks(md).blocks).toEqual([{ open: 2, close: 4 }]);
    expect(removeInternalBlocks(md)).toBe("a\nc\n");
  });

  it("strips a tree in place and reports it", async () => {
    const ws = workspace({
      "docs/a.md": "---\npublic: true\n---\nkeep\n<!-- internal -->\nsecret\n<!-- /internal -->\n",
      "docs/b.md": "# internal\n",
      "docs/sub/c.md": "---\npublic: true\ndraft: true\n---\n",
    });
    const out: string[] = [];
    const status = await main({ argv: [ws], env: {}, cwd: ws, log: (l: string) => out.push(l) });
    expect(status).toBe(0);
    expect(out[0]).toContain("1 pages kept (1 with internal blocks removed), 2 deleted, 1 empty");
    expect(readFileSync(join(ws, "docs/a.md"), "utf8")).toBe("---\npublic: true\n---\nkeep\n");
    expect(existsSync(join(ws, "docs/sub"))).toBe(false);
  });

  it("runs as a script: exit 1 with file:line messages and no change on a malformed marker", () => {
    const ws = workspace({
      "docs/a.md": "---\npublic: true\n---\n<!-- internal -->\nx\n",
      "docs/b.md": "# internal\n",
    });
    // CI sets GITHUB_ACTIONS=true, which makes the script read INPUT_PATH instead of argv.
    const res = spawnSync("node", [script, ws], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      "docs/a.md:4: <!-- internal --> is never closed by <!-- /internal -->",
    );
    expect(existsSync(join(ws, "docs/b.md"))).toBe(true);
  });
});
