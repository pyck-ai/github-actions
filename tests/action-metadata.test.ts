import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// GitHub evaluates `${{ ... }}` anywhere in an action's metadata file while
// loading it, descriptions included, and only a few contexts exist outside
// `runs:` (no `secrets`, for one). An expression there fails every caller at
// "Set up job" with "Unrecognized named-value", and neither actionlint nor
// a local run catches it. jev-check shipped exactly that in an input
// description. Expressions belong under `runs:` only, except the `value:` of
// a composite action's `outputs:`, which GitHub requires to be an expression.

const root = join(__dirname, "..");

function actionFiles(): string[] {
  return readdirSync(root)
    .filter((d) => !d.startsWith(".") && d !== "node_modules")
    .filter((d) => statSync(join(root, d)).isDirectory())
    .flatMap((d) => ["action.yml", "action.yaml"].map((f) => join(d, f)))
    .filter((p) => {
      try {
        return statSync(join(root, p)).isFile();
      } catch {
        return false;
      }
    });
}

function expressionsOutsideRuns(node: unknown, path: string[], out: string[]): string[] {
  if (typeof node === "string") {
    const isOutputValue = path.length === 3 && path[0] === "outputs" && path[2] === "value";
    if (node.includes("${{") && !isOutputValue) out.push(path.join("."));
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => expressionsOutsideRuns(v, [...path, String(i)], out));
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (path.length === 0 && k === "runs") continue;
      expressionsOutsideRuns(v, [...path, k], out);
    }
  }
  return out;
}

describe("action metadata", () => {
  const files = actionFiles();

  it("finds the repo's actions", () => {
    expect(files).toContain(join("jev-check", "action.yml"));
  });

  it.each(files)("%s has no ${{ }} expression outside runs:", (file) => {
    const doc: unknown = parse(readFileSync(join(root, file), "utf8"));
    expect(expressionsOutsideRuns(doc, [], [])).toEqual([]);
  });

  it("docs-check is a node24 action with its six inputs and the files it ships", () => {
    const doc = parse(readFileSync(join(root, "docs-check", "action.yml"), "utf8")) as {
      inputs: Record<string, { default: string }>;
      runs: { using: string; main: string };
    };
    expect(doc.runs).toEqual({ using: "node24", main: "check.mjs" });
    expect(Object.keys(doc.inputs).sort()).toEqual([
      "docs-root",
      "extra-words",
      "markdownlint-config",
      "path",
      "privacy-allow",
      "privacy-deny",
    ]);
    expect(doc.inputs["privacy-allow"]?.default).toBe("");
    expect(doc.inputs["privacy-deny"]?.default).toBe("");
    expect(doc.inputs["path"]?.default).toBe("docs");
    expect(doc.inputs["docs-root"]?.default).toBe("docs");
    const shipped = readdirSync(join(root, "docs-check"));
    expect(shipped).toEqual(
      expect.arrayContaining(["heading-words.txt", "markdownlint-cli2.yaml"]),
    );
  });

  it("docs-strip is a node24 action with its two inputs", () => {
    const doc = parse(readFileSync(join(root, "docs-strip", "action.yml"), "utf8")) as {
      inputs: Record<string, { default: string }>;
      runs: { using: string; main: string };
    };
    expect(doc.runs).toEqual({ using: "node24", main: "strip.mjs" });
    expect(Object.keys(doc.inputs).sort()).toEqual(["docs-root", "path"]);
    expect(doc.inputs["path"]?.default).toBe(".");
    expect(doc.inputs["docs-root"]?.default).toBe("docs");
  });

  it("public-check is a node24 action with its eleven inputs, off unless the repository is public", () => {
    const doc = parse(readFileSync(join(root, "public-check", "action.yml"), "utf8")) as {
      inputs: Record<string, { default: string }>;
      runs: { using: string; main: string };
    };
    expect(doc.runs).toEqual({ using: "node24", main: "check.mjs" });
    expect(Object.keys(doc.inputs).sort()).toEqual([
      "allow-file",
      "docs-root",
      "json",
      "path",
      "privacy-allow",
      "privacy-deny",
      "public-repos",
      "public-skip",
      "repo",
      "repo-visibility",
      "token",
    ]);
    expect(doc.inputs["repo-visibility"]?.default).toBe("");
    expect(doc.inputs["json"]?.default).toBe("false");
    expect(doc.inputs["path"]?.default).toBe(".");
    expect(doc.inputs["docs-root"]?.default).toBe("docs");
  });

  it("jev-check exposes run-script and image, set by a step that runs first", () => {
    const doc = parse(readFileSync(join(root, "jev-check", "action.yml"), "utf8")) as {
      outputs: Record<string, { value: string }>;
      runs: { steps: { id?: string; run: string }[] };
    };
    expect(Object.keys(doc.outputs).sort()).toEqual(["image", "run-script"]);
    expect(doc.outputs["run-script"]?.value).toBe("${{ steps.expose.outputs.run-script }}");
    expect(doc.outputs["image"]?.value).toBe("${{ steps.expose.outputs.image }}");
    const first = doc.runs.steps[0];
    expect(first?.id).toBe("expose");
    expect(first?.run).toContain('run-script=$GITHUB_ACTION_PATH/run.sh" >> "$GITHUB_OUTPUT"');
    expect(first?.run).toContain('image=$IMAGE" >> "$GITHUB_OUTPUT"');
  });
});
