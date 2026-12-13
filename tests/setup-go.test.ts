import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

// Static checks on setup-go/action.yml (the pins, the order of the steps, what
// each nested s3-cache call gets) and behaviour checks on its three scripts,
// run as on the runner: inputs arrive as env vars, results go to
// $GITHUB_OUTPUT and $GITHUB_ENV. The go command is a stub on PATH, so the
// tests do not depend on the Go of the machine they run on.

const dir = join(__dirname, "..", "setup-go");

interface Step {
  id?: string;
  name?: string;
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
const steps = action.runs.steps;
const step = (id: string) => steps.find((s) => s.id === id);
const s3Steps = steps.filter((s) => s.uses?.startsWith("pyck-ai/github-actions/s3-cache@"));

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function parseOutput(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const heredoc = /^([\w-]+)<<(\w+)$/.exec(line);
    if (heredoc) {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== heredoc[2]; i++) body.push(lines[i] ?? "");
      out[heredoc[1] ?? ""] = body.join("\n");
    } else if (line.includes("=")) {
      out[line.slice(0, line.indexOf("="))] = line.slice(line.indexOf("=") + 1);
    }
  }
  return out;
}

function run(
  script: string,
  env: Record<string, string>,
  goVersion?: string,
  files: Record<string, string> = {},
) {
  const d = mkdtempSync(join(tmpdir(), "setup-go-tests-"));
  tmp.push(d);
  const bin = join(d, "bin");
  writeFileSync(join(d, "output"), "");
  writeFileSync(join(d, "env"), "");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(d, name), content);
  // A stub go. Without a version it fails, as a runner with no go. With one it
  // answers only under GOTOOLCHAIN=local: the script must set it, or a real go
  // would download a toolchain.
  mkdirSync(bin);
  const go = join(bin, "go");
  writeFileSync(
    go,
    goVersion === undefined
      ? "#!/bin/sh\nexit 127\n"
      : `#!/bin/sh\n[ "$GOTOOLCHAIN" = local ] || { echo "GOTOOLCHAIN not local" >&2; exit 9; }\necho "${goVersion}"\n`,
  );
  chmodSync(go, 0o755);
  const r = spawnSync("bash", [join(dir, script)], {
    cwd: d,
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      GITHUB_OUTPUT: join(d, "output"),
      GITHUB_ENV: join(d, "env"),
      RUNNER_TEMP: d,
      ...env,
    },
    encoding: "utf8",
  });
  return {
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    output: parseOutput(readFileSync(join(d, "output"), "utf8")),
    env: parseOutput(readFileSync(join(d, "env"), "utf8")),
  };
}

describe("setup-go action.yml", () => {
  it("is a composite action", () => {
    expect(action.runs.using).toBe("composite");
  });

  it("pins actions/setup-go by full commit sha, with a version comment", () => {
    const text = readFileSync(join(dir, "action.yml"), "utf8");
    expect(text).toMatch(/uses: actions\/setup-go@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  });

  it("installs Go off our runners, and on them only when the file asks for more", () => {
    expect(step("install")?.if).toBe(
      "steps.env.outputs.pyck != 'true' || steps.version.outputs.needs-install == 'true'",
    );
    expect(step("install")?.with?.["go-version-file"]).toBe("${{ inputs.go-version-file }}");
    // Its own cache only off our runners; on them s3-cache caches instead.
    expect(step("install")?.with?.["cache"]).toBe("${{ steps.env.outputs.pyck != 'true' }}");
  });

  it("calls s3-cache by one pinned full commit sha in every step", () => {
    expect(s3Steps).toHaveLength(4);
    const pins = new Set(s3Steps.map((s) => s.uses?.replace(/^[^@]*@/, "")));
    expect([...pins]).toHaveLength(1);
    // The sha cannot exist before the s3-cache change is on main; the
    // placeholder keeps the format valid until then. See the README.
    expect([...pins][0]).toMatch(/^[0-9a-f]{40}$/);
  });

  it("passes no credential, endpoint or bucket to s3-cache: the runner pool provides them", () => {
    for (const s of s3Steps) {
      for (const name of ["access-key-id", "secret-access-key", "endpoint", "bucket"]) {
        expect(s.with).not.toHaveProperty(name);
      }
    }
  });

  it("looks the module cache up only in mode save, and reads through the read cache in restore", () => {
    const mod = step("mod");
    expect(mod?.with?.["mode"]).toBe(
      "${{ inputs.modcache == 'save' && 'restore' || inputs.modcache }}",
    );
    expect(mod?.with?.["lookup-only"]).toBe("${{ inputs.modcache == 'save' }}");
  });

  it("restores the newest other entry through the cache server, not the read cache", () => {
    const other = steps.find((s) => s.name === "Restore the newest other Go module cache");
    expect(other?.with?.["mode"]).toBe("restore");
    expect(other?.with?.["read-endpoint"]).toBe("${{ steps.env.outputs.cache-endpoint }}");
  });

  it("downloads and saves the module cache only in mode save on a miss, saving only after a successful download", () => {
    const missInSave =
      "steps.env.outputs.pyck == 'true' && inputs.modcache == 'save' && steps.mod.outputs.cache-hit != 'true'";
    const download = step("download");
    expect(download?.if).toBe(missInSave);
    expect(download?.["continue-on-error"]).toBe(true);
    const save = steps.find((s) => s.name === "Save the Go module cache");
    expect(save?.if).toBe(`${missInSave} && steps.download.outcome == 'success'`);
    expect(save?.with?.["mode"]).toBe("save");
  });

  it("runs the download command from an env var, not from the script text", () => {
    expect(step("download")?.env?.["DOWNLOAD_COMMAND"]).toBe("${{ inputs.download-command }}");
    expect(action.inputs["download-command"]?.default).toBe("go mod download");
  });

  it("caches the build cache in every mode but save, keyed per variant", () => {
    const build = step("build");
    expect(build?.if).toBe("steps.env.outputs.pyck == 'true' && inputs.modcache != 'save'");
    expect(build?.with?.["key"]).toBe("${{ steps.keys.outputs.build-key }}");
    expect(build?.with?.["restore-keys"]).toBe("${{ steps.keys.outputs.build-restore-keys }}");
  });

  it("defaults to a simple repository: restore-save, go.mod, one module entry", () => {
    expect(action.inputs["modcache"]?.default).toBe("restore-save");
    expect(action.inputs["go-version-file"]?.default).toBe("go.mod");
    expect(action.inputs["modcache-scope"]?.default).toBe("all");
    expect(action.inputs["cache-key-prefix"]?.default).toBe("");
  });

  it("resolves the cache directories outside the repository with GOTOOLCHAIN=local", () => {
    const dirs = step("dirs");
    expect(dirs?.env).toEqual({ GOTOOLCHAIN: "local" });
    expect(dirs).toHaveProperty("working-directory", "${{ runner.temp }}");
  });

  it("hashes with hashFiles on the inputs and takes the default branch from the event", () => {
    expect(step("keys")?.env).toMatchObject({
      BUILD_HASH: "${{ hashFiles(inputs.cache-dependency-path) }}",
      MOD_HASH: "${{ hashFiles(inputs.modcache-dependency-path) }}",
      DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
    });
  });
});

describe("setup-go env.sh", () => {
  const pool = {
    PYCK_RUNNER: "firecracker",
    PYCK_GOPROXY: "https://goproxy.example",
    PYCK_GOPRIVATE: "github.com/pyck-ai/*",
  };

  it("on a pyck runner exports the pool's GOPROXY and GOPRIVATE", () => {
    const r = run("env.sh", pool);
    expect(r.status).toBe(0);
    expect(r.output).toEqual({ pyck: "true", "cache-endpoint": "" });
    expect(r.env).toEqual({
      GOPROXY: "https://goproxy.example",
      GOPRIVATE: "github.com/pyck-ai/*",
    });
  });

  it("passes the pool's cache endpoint on, for the restore that must not use the read cache", () => {
    const r = run("env.sh", { ...pool, PYCK_CACHE_ENDPOINT: "http://cache:9000" });
    expect(r.output["cache-endpoint"]).toBe("http://cache:9000");
  });

  it("falls back to the Go default proxy when the pool sets none", () => {
    const r = run("env.sh", { PYCK_RUNNER: "firecracker" });
    expect(r.env).toEqual({ GOPROXY: "https://proxy.golang.org,direct" });
  });

  it("off our runners sets the Go default proxy only, and never GOPRIVATE", () => {
    const r = run("env.sh", { PYCK_GOPRIVATE: "github.com/pyck-ai/*" });
    expect(r.output).toEqual({ pyck: "false", "cache-endpoint": "" });
    expect(r.env).toEqual({ GOPROXY: "https://proxy.golang.org,direct" });
  });

  it("does not override what the workflow set", () => {
    const r = run("env.sh", { ...pool, GOPROXY: "off", GOPRIVATE: "example.com/*" });
    expect(r.env).toEqual({});
  });
});

describe("setup-go go-version.sh", () => {
  const check = (goMod: string, local: string | undefined, file = "go.mod") =>
    run("go-version.sh", { GO_VERSION_FILE: file }, local, { [file]: goMod });

  it.each([
    ["module x\n\ngo 1.21\n", "go1.27.4", "1.21", "false"],
    ["module x\n\ngo 1.27.4\n", "go1.27.4", "1.27.4", "false"],
    ["module x\n\ngo 1.27\n", "go1.27.4", "1.27", "false"],
    ["module x\n\ngo 1.27.5\n", "go1.27.4", "1.27.5", "true"],
    ["module x\n\ngo 1.27.10\n", "go1.27.9", "1.27.10", "true"],
    ["module x\n\ngo 1.27.9\n", "go1.27.10", "1.27.9", "false"],
    // The toolchain line wins over the go line.
    ["module x\n\ngo 1.21\ntoolchain go1.99.1\n", "go1.27.4", "1.99.1", "true"],
    ["module x\n\ngo 1.21\ntoolchain default\n", "go1.27.4", "1.21", "false"],
    // A pre-release on either side is left to actions/setup-go.
    ["module x\n\ngo 1.28rc1\n", "go1.27.4", "1.28rc1", "true"],
    ["module x\n\ngo 1.21\n", "go1.28rc1", "1.21", "true"],
    // Go's own experiment suffix is not a pre-release.
    ["module x\n\ngo 1.21\n", "go1.27.4-X:nodwarf5", "1.21", "false"],
    // No go at all.
    ["module x\n\ngo 1.21\n", undefined, "1.21", "true"],
  ])("%j with runner %s asks for %s, install: %s", (goMod, local, required, install) => {
    const r = check(goMod, local);
    expect(r.status).toBe(0);
    expect(r.output).toEqual({ required, "needs-install": install });
  });

  it("reads a go.work", () => {
    const r = check("go 1.22.0\n\nuse .\n", "go1.21.0", "go.work");
    expect(r.output).toEqual({ required: "1.22.0", "needs-install": "true" });
  });

  it("asks go with GOTOOLCHAIN=local, so that nothing is downloaded", () => {
    const r = check("module x\n\ngo 1.21\n", "go1.27.4");
    expect(r.stderr).not.toContain("GOTOOLCHAIN not local");
    expect(r.output["needs-install"]).toBe("false");
  });

  it("fails on a file with no go line, and on a missing file", () => {
    expect(check("module x\n", "go1.27.4").status).toBe(1);
    const r = run("go-version.sh", { GO_VERSION_FILE: "nope.mod" }, "go1.27.4");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("does not exist");
  });
});

describe("setup-go keys.sh", () => {
  const base = {
    GITHUB_REPOSITORY: "pyck-ai/pyck",
    KEY_PREFIX: "",
    KEY_VARIANT: "test",
    KEY_SCOPE: "all",
    MODCACHE: "restore-save",
    REF_NAME: "feat/x",
    DEFAULT_BRANCH: "main",
    COMMIT_SHA: "abc123",
    BUILD_HASH: "bh",
    MOD_HASH: "mh",
  };

  it("builds the GOCACHE key and restore keys: own ref with and without the hash, then the default branch", () => {
    const r = run("keys.sh", base);
    expect(r.status).toBe(0);
    expect(r.output["build-key"]).toBe("go-pyck/test@feat/x:bh-abc123");
    expect(r.output["build-restore-keys"].split("\n")).toEqual([
      "go-pyck/test@feat/x:bh-",
      "go-pyck/test@feat/x:",
      "go-pyck/test@main:bh-",
      "go-pyck/test@main:",
    ]);
  });

  it("builds the module key without a commit sha, and tries the default branch's hash first", () => {
    const r = run("keys.sh", base);
    expect(r.output["mod-key"]).toBe("go-modcache/all@feat/x:mh");
    expect(r.output["mod-restore-keys"].split("\n")).toEqual([
      "go-modcache/all@main:mh",
      "go-modcache/all@feat/x:",
      "go-modcache/all@main:",
    ]);
  });

  it("uses the event's default branch, not 'main'", () => {
    const r = run("keys.sh", { ...base, DEFAULT_BRANCH: "trunk" });
    expect(r.output["build-restore-keys"]).toContain("go-pyck/test@trunk:");
    expect(r.output["build-restore-keys"]).not.toContain("@main:");
  });

  it("lists each restore key once on the default branch", () => {
    const r = run("keys.sh", { ...base, REF_NAME: "main" });
    expect(r.output["build-restore-keys"].split("\n")).toEqual([
      "go-pyck/test@main:bh-",
      "go-pyck/test@main:",
    ]);
    expect(r.output["mod-restore-keys"].split("\n")).toEqual([
      "go-modcache/all@main:mh",
      "go-modcache/all@main:",
    ]);
  });

  it("replaces ',' in a ref, which runs-on/cache rejects in a key", () => {
    const r = run("keys.sh", { ...base, REF_NAME: "a,b" });
    expect(r.output["build-key"]).toBe("go-pyck/test@a_b:bh-abc123");
  });

  it("takes the module from cache-key-prefix, which may hold '/'", () => {
    const r = run("keys.sh", { ...base, KEY_PREFIX: "backend/picking" });
    expect(r.output["build-key"]).toBe("go-backend/picking/test@feat/x:bh-abc123");
  });

  // The prune script of pyck-ai/pyck parses go-<module>@<ref>:<rest>: the
  // module ends at the first '@', the ref at the last ':'.
  it.each([
    ["build-key", "pyck/test", "feat/x"],
    ["mod-key", "modcache/all", "feat/x"],
  ])("%s parses as the prune script does", (name, module, ref) => {
    const key = run("keys.sh", base).output[name] ?? "";
    const m = /^go-(?<module>[^@]+)@(?<ref>.+):(?<sum>[^:]*)$/.exec(key);
    expect(m?.groups).toMatchObject({ module, ref });
  });

  it.each([
    ["KEY_PREFIX", "a@b"],
    ["KEY_VARIANT", "a:b"],
    ["KEY_SCOPE", "a,b"],
    ["KEY_VARIANT", "a b"],
  ])("fails on %s=%j, which would break the key shape", (name, value) => {
    const r = run("keys.sh", { ...base, [name]: value });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("must match");
  });

  it("fails on an unknown modcache mode", () => {
    const r = run("keys.sh", { ...base, MODCACHE: "both" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("modcache must be");
  });
});
