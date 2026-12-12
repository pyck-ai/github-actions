import { run } from "@docker/actions-toolkit";
import { cleanup, setup } from "./main.js";

// `run` calls `setup` in the main step and `cleanup` in the post step. No
// top-level await: ncc bundles to CommonJS.
void run(setup, cleanup);
