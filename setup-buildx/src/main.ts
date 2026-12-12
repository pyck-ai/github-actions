// The setup path is adapted from docker/setup-buildx-action src/main.ts and
// src/context.ts at f87e5991a6d7451dcb8d9637bfbc97413f497069 (Apache-2.0),
// with every input at its default. The detection of a builder that already
// exists is new. See docs/sources.md.
import * as crypto from "node:crypto";
import * as core from "@actions/core";
import { Buildx } from "@docker/actions-toolkit/lib/buildx/buildx.js";
import { Builder } from "@docker/actions-toolkit/lib/buildx/builder.js";
import { Docker } from "@docker/actions-toolkit/lib/docker/docker.js";
import { Exec } from "@docker/actions-toolkit/lib/exec.js";
import { Toolkit } from "@docker/actions-toolkit/lib/toolkit.js";
import type { BuilderInfo } from "@docker/actions-toolkit/lib/types/buildx/builder.js";
import * as stateHelper from "./state-helper.js";

// Upstream's defaults for `driver: docker-container` with no flags given.
const BUILDKIT_IMAGE = "moby/buildkit:buildx-stable-1";
const BUILDKITD_FLAGS =
  "--allow-insecure-entitlement security.insecure --allow-insecure-entitlement network.host";

async function runBuildx(toolkit: Toolkit, args: string[], failure: string): Promise<void> {
  const cmd = await toolkit.buildx.getCommand(args);
  const res = await Exec.getExecOutput(cmd.command, cmd.args, { ignoreReturnCode: true });
  if (res.exitCode !== 0) {
    throw new Error(`${failure}: ${Buildx.getErrorMessage(res.stderr)}`);
  }
}

function setBuilderOutputs(name: string, info: BuilderInfo): void {
  const platforms = new Set(info.nodes.flatMap((node) => node.platforms?.split(",") ?? []));
  core.setOutput("name", name);
  core.setOutput("driver", info.driver);
  core.setOutput("platforms", [...platforms].join(","));
  core.setOutput("nodes", JSON.stringify(info.nodes, undefined, 2));
}

export async function setup(): Promise<void> {
  const toolkit = new Toolkit();

  // The runner already provides a builder (BUILDX_BUILDER is the buildx
  // client's own selector): report it and leave it alone. No state is saved,
  // so the post step removes nothing.
  const existing = process.env["BUILDX_BUILDER"];
  if (existing && (await toolkit.builder.exists(existing))) {
    core.info(`Using the builder ${existing} that the runner provides`);
    setBuilderOutputs(existing, await toolkit.builder.inspect(existing));
    return;
  }

  const standalone = await toolkit.buildx.isStandalone();
  stateHelper.setStandalone(standalone);

  await core.group("Docker info", async () => {
    try {
      await Docker.printVersion();
      await Docker.printInfo();
    } catch (e) {
      core.info(e instanceof Error ? e.message : String(e));
    }
  });

  if (!(await toolkit.buildx.isAvailable())) {
    const toolPath = await core.group("Download buildx from GitHub Releases", () =>
      toolkit.buildxInstall.download({ version: "latest" }),
    );
    await core.group("Install buildx", async () => {
      if (standalone) {
        await toolkit.buildxInstall.installStandalone(toolPath);
      } else {
        await toolkit.buildxInstall.installPlugin(toolPath);
      }
    });
  }

  await core.group("Buildx version", () => toolkit.buildx.printVersion());

  const name = `builder-${crypto.randomUUID()}`;
  stateHelper.setBuilderName(name);

  if (!standalone) {
    await core.group("Pulling BuildKit image(s)", () => Docker.pull(BUILDKIT_IMAGE));
  }

  await core.group("Creating a new builder instance", () =>
    runBuildx(
      toolkit,
      [
        "create",
        "--name",
        name,
        "--driver",
        "docker-container",
        "--buildkitd-flags",
        BUILDKITD_FLAGS,
        "--use",
      ],
      `Failed to create builder ${name}`,
    ),
  );

  await core.group("Booting builder", () =>
    runBuildx(toolkit, ["inspect", "--bootstrap", "--builder", name], "Failed to boot builder"),
  );

  const info = await toolkit.builder.inspect(name);
  await core.group("Inspect builder", async () => {
    core.info(JSON.stringify(info, undefined, 2));
    setBuilderOutputs(name, info);
  });
}

export async function cleanup(): Promise<void> {
  const name = stateHelper.builderName;
  if (name.length === 0) {
    return;
  }
  await core.group("Removing builder", async () => {
    const buildx = new Buildx({ standalone: stateHelper.standalone });
    if (!(await new Builder({ buildx }).exists(name))) {
      core.info(`${name} does not exist`);
      return;
    }
    const rm = await buildx.getCommand(["rm", name]);
    const res = await Exec.getExecOutput(rm.command, rm.args, { ignoreReturnCode: true });
    if (res.exitCode !== 0) {
      core.warning(`Failed to remove builder ${name}: ${Buildx.getErrorMessage(res.stderr)}`);
    }
  });
}
