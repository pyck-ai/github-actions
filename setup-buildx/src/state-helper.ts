// Adapted from docker/setup-buildx-action src/state-helper.ts at
// f87e5991a6d7451dcb8d9637bfbc97413f497069 (Apache-2.0), cut down to the
// state this action keeps. See docs/sources.md.
import * as core from "@actions/core";

export const standalone = /true/i.test(process.env["STATE_standalone"] ?? "");
export const builderName = process.env["STATE_builderName"] ?? "";

export function setStandalone(value: boolean): void {
  core.saveState("standalone", value);
}

export function setBuilderName(value: string): void {
  core.saveState("builderName", value);
}
