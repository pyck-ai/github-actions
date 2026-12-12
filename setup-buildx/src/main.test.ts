import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The toolkit, @actions/core and the exec wrapper are mocked: no test runs
// docker, buildx or the runner's file commands.

const m = vi.hoisted(() => {
  const outputs: Record<string, string> = {};
  const state: Record<string, string> = {};
  const toolkit = {
    builder: { exists: vi.fn(), inspect: vi.fn() },
    buildx: {
      isStandalone: vi.fn(),
      isAvailable: vi.fn(),
      printVersion: vi.fn(),
      getCommand: vi.fn(async (args: string[]) => ({
        command: "docker",
        args: ["buildx", ...args],
      })),
    },
    buildxInstall: {
      download: vi.fn(),
      installPlugin: vi.fn(),
      installStandalone: vi.fn(),
    },
  };
  return {
    outputs,
    state,
    toolkit,
    execOutput: vi.fn(),
    pull: vi.fn(),
    builderExists: vi.fn(),
    warning: vi.fn(),
  };
});

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  warning: m.warning,
  group: async (_name: string, fn: () => Promise<unknown>) => fn(),
  setOutput: (k: string, v: string) => {
    m.outputs[k] = v;
  },
  saveState: (k: string, v: unknown) => {
    m.state[k] = String(v);
  },
}));
vi.mock("@docker/actions-toolkit/lib/toolkit.js", () => ({
  Toolkit: vi.fn(function () {
    return m.toolkit;
  }),
}));
vi.mock("@docker/actions-toolkit/lib/exec.js", () => ({
  Exec: { getExecOutput: m.execOutput },
}));
vi.mock("@docker/actions-toolkit/lib/docker/docker.js", () => ({
  Docker: { printVersion: vi.fn(), printInfo: vi.fn(), pull: m.pull },
}));
vi.mock("@docker/actions-toolkit/lib/buildx/buildx.js", () => ({
  Buildx: Object.assign(
    vi.fn(function () {
      return m.toolkit.buildx;
    }),
    { getErrorMessage: (stderr: string) => stderr.trim() },
  ),
}));
vi.mock("@docker/actions-toolkit/lib/buildx/builder.js", () => ({
  Builder: vi.fn(function () {
    return { exists: m.builderExists };
  }),
}));

const INFO = {
  driver: "remote",
  nodes: [{ name: "pyck0", platforms: "linux/amd64,linux/arm64" }, { platforms: "linux/amd64" }],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  for (const k of Object.keys(m.outputs)) delete m.outputs[k];
  for (const k of Object.keys(m.state)) delete m.state[k];
  delete process.env["BUILDX_BUILDER"];
  delete process.env["STATE_builderName"];
  delete process.env["STATE_standalone"];
  m.toolkit.builder.inspect.mockResolvedValue(INFO);
  m.toolkit.buildx.isStandalone.mockResolvedValue(false);
  m.toolkit.buildx.isAvailable.mockResolvedValue(true);
  m.execOutput.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
});

afterEach(() => {
  delete process.env["BUILDX_BUILDER"];
  delete process.env["STATE_builderName"];
  delete process.env["STATE_standalone"];
});

async function load() {
  return import("./main.js");
}

function execCalls(): string[] {
  return m.execOutput.mock.calls.map(([cmd, args]) => `${cmd} ${(args as string[]).join(" ")}`);
}

describe("setup, builder provided by the runner", () => {
  it("reports the builder and creates nothing when BUILDX_BUILDER names a known builder", async () => {
    process.env["BUILDX_BUILDER"] = "pyck";
    m.toolkit.builder.exists.mockResolvedValue(true);
    const { setup } = await load();

    await setup();

    expect(m.toolkit.builder.exists).toHaveBeenCalledWith("pyck");
    expect(m.outputs).toEqual({
      name: "pyck",
      driver: "remote",
      platforms: "linux/amd64,linux/arm64",
      nodes: JSON.stringify(INFO.nodes, undefined, 2),
    });
    expect(m.execOutput).not.toHaveBeenCalled();
    expect(m.pull).not.toHaveBeenCalled();
    expect(m.toolkit.buildxInstall.download).not.toHaveBeenCalled();
    expect(m.state).toEqual({});
  });
});

describe("setup, fallback", () => {
  async function expectFallback(): Promise<string> {
    const name = m.outputs["name"];
    expect(name).toMatch(/^builder-[0-9a-f-]{36}$/);
    expect(m.state).toEqual({ standalone: "false", builderName: name });
    expect(m.pull).toHaveBeenCalledWith("moby/buildkit:buildx-stable-1");
    expect(execCalls()).toEqual([
      `docker buildx create --name ${name} --driver docker-container --buildkitd-flags --allow-insecure-entitlement security.insecure --allow-insecure-entitlement network.host --use`,
      `docker buildx inspect --bootstrap --builder ${name}`,
    ]);
    expect(m.outputs["driver"]).toBe("remote");
    return name as string;
  }

  it("sets up a docker-container builder when BUILDX_BUILDER is unset", async () => {
    const { setup } = await load();

    await setup();

    expect(m.toolkit.builder.exists).not.toHaveBeenCalled();
    const name = await expectFallback();
    expect(m.toolkit.builder.inspect).toHaveBeenCalledWith(name);
    expect(m.toolkit.buildxInstall.download).not.toHaveBeenCalled();
  });

  it("sets up a builder when BUILDX_BUILDER names a builder buildx does not know", async () => {
    process.env["BUILDX_BUILDER"] = "pyck";
    m.toolkit.builder.exists.mockResolvedValue(false);
    const { setup } = await load();

    await setup();

    expect(m.toolkit.builder.exists).toHaveBeenCalledWith("pyck");
    await expectFallback();
  });

  it("sets up a builder when BUILDX_BUILDER is empty", async () => {
    process.env["BUILDX_BUILDER"] = "";
    const { setup } = await load();

    await setup();

    expect(m.toolkit.builder.exists).not.toHaveBeenCalled();
    await expectFallback();
  });

  it("downloads and installs the latest buildx plugin only when buildx is missing", async () => {
    m.toolkit.buildx.isAvailable.mockResolvedValue(false);
    m.toolkit.buildxInstall.download.mockResolvedValue("/tmp/buildx");
    const { setup } = await load();

    await setup();

    expect(m.toolkit.buildxInstall.download).toHaveBeenCalledWith({ version: "latest" });
    expect(m.toolkit.buildxInstall.installPlugin).toHaveBeenCalledWith("/tmp/buildx");
    expect(m.toolkit.buildxInstall.installStandalone).not.toHaveBeenCalled();
  });

  it("does not pull the BuildKit image when buildx is a standalone binary", async () => {
    m.toolkit.buildx.isStandalone.mockResolvedValue(true);
    const { setup } = await load();

    await setup();

    expect(m.pull).not.toHaveBeenCalled();
    expect(m.state["standalone"]).toBe("true");
  });

  it("fails with buildx's error when the builder cannot be created", async () => {
    m.execOutput.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "denied" });
    const { setup } = await load();

    await expect(setup()).rejects.toThrow(/^Failed to create builder builder-.+: denied$/);
  });

  it("fails with buildx's error when the builder cannot boot", async () => {
    m.execOutput
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "no daemon" });
    const { setup } = await load();

    await expect(setup()).rejects.toThrow("Failed to boot builder: no daemon");
  });
});

describe("cleanup", () => {
  it("does nothing when setup saved no builder, as when the runner provided it", async () => {
    const { cleanup } = await load();

    await cleanup();

    expect(m.builderExists).not.toHaveBeenCalled();
    expect(m.execOutput).not.toHaveBeenCalled();
  });

  it("removes the builder setup created", async () => {
    process.env["STATE_builderName"] = "builder-1";
    m.builderExists.mockResolvedValue(true);
    const { cleanup } = await load();

    await cleanup();

    expect(execCalls()).toEqual(["docker buildx rm builder-1"]);
    expect(m.warning).not.toHaveBeenCalled();
  });

  it("only warns when the removal fails", async () => {
    process.env["STATE_builderName"] = "builder-1";
    m.builderExists.mockResolvedValue(true);
    m.execOutput.mockResolvedValue({ exitCode: 1, stdout: "", stderr: "busy" });
    const { cleanup } = await load();

    await cleanup();

    expect(m.warning).toHaveBeenCalledWith("Failed to remove builder builder-1: busy");
  });

  it("skips the removal when the builder is already gone", async () => {
    process.env["STATE_builderName"] = "builder-1";
    m.builderExists.mockResolvedValue(false);
    const { cleanup } = await load();

    await cleanup();

    expect(m.execOutput).not.toHaveBeenCalled();
  });
});
