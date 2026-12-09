import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

// Static checks on s3-cache/action.yml (the three runs-on/cache steps stay in
// step with each other) and behaviour checks on s3-cache/check.sh, run as on
// the runner: inputs arrive as S3_CACHE_* env vars, the runner pool's settings
// as PYCK_CACHE_* env vars, the result goes to $GITHUB_OUTPUT.

const dir = join(__dirname, "..", "s3-cache");
const script = join(dir, "check.sh");

interface Step {
  id?: string;
  if?: string;
  uses?: string;
  "continue-on-error"?: boolean | string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Action {
  inputs: Record<string, { required?: boolean; default?: string }>;
  outputs: Record<string, { value: string }>;
  runs: { using: string; steps: Step[] };
}

const action = parse(readFileSync(join(dir, "action.yml"), "utf8")) as Action;
const cacheSteps = action.runs.steps.filter((s) => s.uses?.startsWith("runs-on/cache"));

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function parseOutput(output: string): Record<string, string> {
  return Object.fromEntries(
    output
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

function runCheck(env: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), "s3-cache-tests-"));
  tmp.push(d);
  const out = join(d, "output");
  const r = spawnSync("bash", [script], {
    env: { PATH: process.env["PATH"] ?? "", GITHUB_OUTPUT: out, ...env },
    encoding: "utf8",
  });
  let output = "";
  try {
    output = readFileSync(out, "utf8");
  } catch {
    // nothing written
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, output };
}

const ok = {
  S3_CACHE_MODE: "restore-save",
  S3_CACHE_BUCKET: "gha-cache",
  S3_CACHE_ENDPOINT: "http://gha-cache.github-runner.svc:9000",
  S3_CACHE_ACCESS_KEY_ID: "id",
  S3_CACHE_SECRET_ACCESS_KEY: "secret",
};

describe("s3-cache action.yml", () => {
  it("is a composite action", () => {
    expect(action.runs.using).toBe("composite");
  });

  it("has no baked-in setting: every connection input defaults to empty, the pool provides it", () => {
    for (const name of [
      "endpoint",
      "read-endpoint",
      "bucket",
      "access-key-id",
      "secret-access-key",
    ]) {
      expect(action.inputs[name]?.required).toBeFalsy();
      expect(action.inputs[name]?.default).toBe("");
    }
    expect(action.inputs["mode"]?.default).toBe("restore-save");
  });

  it("hands every connection input to check.sh, which resolves the pool's defaults", () => {
    const check = action.runs.steps.find((s) => s.id === "check");
    expect(check?.env).toEqual({
      S3_CACHE_MODE: "${{ inputs.mode }}",
      S3_CACHE_LOOKUP_ONLY: "${{ inputs.lookup-only }}",
      S3_CACHE_BUCKET: "${{ inputs.bucket }}",
      S3_CACHE_ENDPOINT: "${{ inputs.endpoint }}",
      S3_CACHE_READ_ENDPOINT: "${{ inputs.read-endpoint }}",
      S3_CACHE_ACCESS_KEY_ID: "${{ inputs.access-key-id }}",
      S3_CACHE_SECRET_ACCESS_KEY: "${{ inputs.secret-access-key }}",
    });
  });

  it("uses runs-on/cache, restore and save, pinned to one full commit sha", () => {
    expect(cacheSteps.map((s) => s.uses?.replace(/@.*/, ""))).toEqual([
      "runs-on/cache",
      "runs-on/cache/restore",
      "runs-on/cache/save",
    ]);
    const pins = new Set(cacheSteps.map((s) => s.uses?.replace(/^[^@]*@/, "")));
    expect([...pins]).toHaveLength(1);
    expect([...pins][0]).toMatch(/^[0-9a-f]{40}$/);
  });

  it("gives every runs-on/cache step the same S3 env, from the resolved settings only", () => {
    for (const step of cacheSteps) {
      expect(step.env).toEqual({
        AWS_ACCESS_KEY_ID: "${{ steps.check.outputs.access-key-id }}",
        AWS_SECRET_ACCESS_KEY: "${{ steps.check.outputs.secret-access-key }}",
        AWS_REGION: "us-east-1",
        RUNS_ON_S3_BUCKET_CACHE: "${{ steps.check.outputs.bucket }}",
        RUNS_ON_S3_BUCKET_ENDPOINT: "${{ steps.check.outputs.endpoint }}",
        RUNS_ON_S3_FORCE_PATH_STYLE: "true",
        // Empty: runs-on/cache deletes the AWS_* credentials when it is set.
        RUNS_ON_RUNNER_NAME: "",
      });
    }
  });

  it("runs each step for one mode and only when the settings check passed", () => {
    const modes = cacheSteps.map((s) => s.if);
    expect(modes).toEqual([
      "steps.check.outputs.enabled == 'true' && inputs.mode == 'restore-save'",
      "steps.check.outputs.enabled == 'true' && inputs.mode == 'restore'",
      "steps.check.outputs.enabled == 'true' && inputs.mode == 'save'",
    ]);
  });

  it("never fails the job on a cache error, except fail-on-cache-miss", () => {
    const [both, restore, save] = cacheSteps;
    const failOnMiss = "${{ inputs.fail-on-cache-miss != 'true' }}";
    expect(both?.["continue-on-error"]).toBe(failOnMiss);
    expect(restore?.["continue-on-error"]).toBe(failOnMiss);
    expect(save?.["continue-on-error"]).toBe(true);
  });

  it("passes only the inputs each runs-on/cache entry point takes", () => {
    const [both, restore, save] = cacheSteps;
    const restoring = ["path", "key", "restore-keys", "lookup-only", "fail-on-cache-miss"];
    expect(Object.keys(both?.with ?? {})).toEqual(restoring);
    expect(Object.keys(restore?.with ?? {})).toEqual(restoring);
    expect(Object.keys(save?.with ?? {})).toEqual(["path", "key"]);
  });

  it("exposes cache-hit and cache-matched-key from the step that ran", () => {
    expect(action.outputs["cache-hit"]?.value).toBe(
      "${{ steps.both.outputs.cache-hit || steps.restore.outputs.cache-hit }}",
    );
    expect(action.outputs["cache-matched-key"]?.value).toBe(
      "${{ steps.restore.outputs.cache-matched-key }}",
    );
  });
});

describe("s3-cache check.sh", () => {
  it.each(["restore-save", "restore", "save"])("enables mode %s", (mode) => {
    const r = runCheck({ ...ok, S3_CACHE_MODE: mode });
    expect(r.status).toBe(0);
    expect(parseOutput(r.output)).toEqual({
      enabled: "true",
      endpoint: ok.S3_CACHE_ENDPOINT,
      bucket: "gha-cache",
      "access-key-id": "id",
      "secret-access-key": "secret",
    });
  });

  it.each(["", "restore_save", "Save"])("fails on mode '%s'", (mode) => {
    const r = runCheck({ ...ok, S3_CACHE_MODE: mode });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("mode must be");
    expect(r.output).toBe("");
  });

  it.each([
    ["S3_CACHE_ACCESS_KEY_ID", "access-key-id"],
    ["S3_CACHE_SECRET_ACCESS_KEY", "secret-access-key"],
    ["S3_CACHE_BUCKET", "bucket"],
    ["S3_CACHE_ENDPOINT", "endpoint"],
  ])("warns and skips, without failing, when %s is empty", (name, input) => {
    const r = runCheck({ ...ok, [name]: "" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`::warning::s3-cache: ${input} empty`);
    expect(r.output).toBe("enabled=false\n");
  });

  it("takes every setting from the runner pool's PYCK_CACHE_* variables when the input is empty", () => {
    const r = runCheck({
      S3_CACHE_MODE: "restore-save",
      PYCK_CACHE_ENDPOINT: "http://pool:9000",
      PYCK_CACHE_BUCKET: "pool-bucket",
      PYCK_CACHE_ACCESS_KEY_ID: "pool-id",
      PYCK_CACHE_SECRET_ACCESS_KEY: "pool-secret",
    });
    expect(r.status).toBe(0);
    expect(parseOutput(r.output)).toEqual({
      enabled: "true",
      endpoint: "http://pool:9000",
      bucket: "pool-bucket",
      "access-key-id": "pool-id",
      "secret-access-key": "pool-secret",
    });
  });

  it("lets an input win over the pool's variable", () => {
    const r = runCheck({
      ...ok,
      PYCK_CACHE_ENDPOINT: "http://pool:9000",
      PYCK_CACHE_BUCKET: "pool-bucket",
      PYCK_CACHE_ACCESS_KEY_ID: "pool-id",
      PYCK_CACHE_SECRET_ACCESS_KEY: "pool-secret",
    });
    expect(parseOutput(r.output)).toMatchObject({
      endpoint: ok.S3_CACHE_ENDPOINT,
      bucket: "gha-cache",
      "access-key-id": "id",
      "secret-access-key": "secret",
    });
  });

  describe("read endpoint", () => {
    const read = { ...ok, S3_CACHE_READ_ENDPOINT: "http://node:9000" };

    it("serves a downloading restore", () => {
      const r = runCheck({ ...read, S3_CACHE_MODE: "restore", S3_CACHE_LOOKUP_ONLY: "false" });
      expect(parseOutput(r.output)["endpoint"]).toBe("http://node:9000");
    });

    it("comes from PYCK_CACHE_READ_ENDPOINT when the input is empty", () => {
      const r = runCheck({
        ...ok,
        S3_CACHE_MODE: "restore",
        PYCK_CACHE_READ_ENDPOINT: "http://node-pool:9000",
      });
      expect(parseOutput(r.output)["endpoint"]).toBe("http://node-pool:9000");
    });

    it.each([
      ["a lookup", { S3_CACHE_MODE: "restore", S3_CACHE_LOOKUP_ONLY: "true" }],
      ["a save", { S3_CACHE_MODE: "save" }],
      ["a restore-save", { S3_CACHE_MODE: "restore-save" }],
    ])("is not used for %s: the node cache holds no listings and takes no writes", (_n, env) => {
      const r = runCheck({ ...read, ...env });
      expect(parseOutput(r.output)["endpoint"]).toBe(ok.S3_CACHE_ENDPOINT);
    });

    it("falls back to the endpoint when none is set", () => {
      const r = runCheck({ ...ok, S3_CACHE_MODE: "restore" });
      expect(parseOutput(r.output)["endpoint"]).toBe(ok.S3_CACHE_ENDPOINT);
    });
  });

  it("names every empty setting in the warning", () => {
    const r = runCheck({ ...ok, S3_CACHE_ACCESS_KEY_ID: "", S3_CACHE_SECRET_ACCESS_KEY: "" });
    expect(r.stdout).toContain("access-key-id secret-access-key empty");
  });

  it("never prints a credential", () => {
    const r = runCheck({ ...ok, S3_CACHE_BUCKET: "" });
    expect(r.stdout + r.stderr).not.toContain("secret");
  });
});
