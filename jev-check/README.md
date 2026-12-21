# jev-check

<!-- toc
## Contents

- [Inputs](#inputs)
- [Outputs](#outputs)
- [Behavior](#behavior)
- [Design](#design)
-->

Runs TypeSafe's jev CLI once per input file and writes one result per file.

A plain-bash composite action, not a CLI. Inputs and defaults live in `jev-check/action.yml`; the script's argument contract is the header of `jev-check/run.sh`.

## Inputs

- `input-dir`: directory of `*.json` files, each a complete `jev check -j` input object: `{"context": string, "propositions": [string, ...]}`.
- `output-dir`: where results are written.
- `command` (optional): `check` (default) or `ask`. `ask` runs `jev ask -j` (`{"state": ..., "questions": {...}}`) for every file. Any other value exits 2 before anything is pulled or written.
- `models` (optional): whitespace or newline separated list of model slugs, e.g. `typesafe/jev-1.14 liquid/d1-ultra`. Empty (the default) runs each file once on jev's default model. Otherwise each file runs once per model with jev's root flag `--model <slug>` (before the command), and the outputs are named `X@<suffix>.json` / `X@<suffix>.error`, where `<suffix>` is the slug with every character outside `[A-Za-z0-9._-]` replaced by `_` (`typesafe/jev-1.14` becomes `typesafe_jev-1.14`). A slug not matching `^~?[A-Za-z0-9._-]+/[A-Za-z0-9._:-]+$` exits 2 before anything is pulled or written.
- `image` (optional): the jev CLI image. Defaults to `ghcr.io/pyck-ai/jev-cli` pinned by digest, defined once in `jev-check/action.yml`.
- `openrouter-api-key`: passed into the container by name only (`-e OPENROUTER_API_KEY`, no `=value`), never as a command-line value visible to `docker inspect` or a process listing on the runner host. Required for `route: auto` and `direct` (an empty key exits 2 before anything is pulled or written); optional with `route: proxy`, where jev never reads it (then no `OPENROUTER_API_KEY` reaches the container).
- `pyckllm-api-key` (optional): LiteLLM virtual key for the org's LiteLLM proxy. Empty (the default) keeps jev on OpenRouter directly, exactly as without the proxy inputs. Passed by name only, like the OpenRouter key.
- `pyckllm-base-url` (optional): proxy base root. Empty uses jev's own default, `http://127.0.0.1:53986`. Inside the container `127.0.0.1` is the container itself, so a local proxy URL only works with host networking; in CI pass the proxy address from a repository variable.
- `route` (optional): `auto` (default; proxy when `pyckllm-api-key` is set and usable, else OpenRouter directly), `proxy` (fail if the proxy is unusable, no fallback; needs `pyckllm-api-key`) or `direct` (never use the proxy). Any other value exits 2 before anything is pulled or written. The semantics are jev's, see the configuration page of the jev CLI.

When calling `jev-check/run.sh` directly, the three proxy inputs are the environment variables `PYCKLLM_API_KEY`, `PYCKLLM_BASE_URL` and `JEV_CLI_ROUTE`, and `models` is `JEV_MODELS`; none is a positional argument, so the five-argument form keeps working. The proxy variables reach the container only when `PYCKLLM_API_KEY` is set.

## Outputs

- `run-script`: the absolute path of `jev-check/run.sh` on the runner.
- `image`: the jev CLI image reference the action uses (the `image` input after its default).

Both are set on every run, including over an empty `input-dir`, so a caller that must batch its own calls (for example to stop on a cost cap, which one step over a whole directory cannot do) runs the action once over an empty directory to get them, then calls `run-script` itself per batch:

```bash
JEV_MODELS="$models" PYCKLLM_API_KEY="$key" PYCKLLM_BASE_URL="$url" JEV_CLI_ROUTE="$route" \
  "$RUN_SCRIPT" "$batch_in" "$batch_out" "$OPENROUTER_API_KEY" "$IMAGE" ask
```

The arguments are, in order, the input directory, the output directory, the OpenRouter API key, the image (the `image` output) and the command (`check` or `ask`). The environment is `JEV_MODELS`, `PYCKLLM_API_KEY`, `PYCKLLM_BASE_URL` and `JEV_CLI_ROUTE`, as above. The header of `jev-check/run.sh` owns the details.

`run.sh`'s arguments and environment are a public contract of the action: changing them is a breaking change of the action.

## Behavior

- For each `X.json`, writes `X.json` (jev's `-o json` result) on success or `X.error` (jev's stderr plus its exit code) on failure. With `models`, the same per model, as `X@<suffix>.json` / `X@<suffix>.error`.
- Continues past a failure, so one run reports every broken input rather than one failure per rerun, and fails the step if any input failed.
- jev exit status `0` and `1` (some proposition needs review) both print a complete JSON result and both write `X.json`. Any other status writes `X.error`.
- An empty (or all-non-`.json`) `input-dir` is logged and not a failure.
- `jev-check/run.sh` pulls the image once, then runs one `docker run` per input file and model (input on stdin, result on stdout, no bind mounts).
- The container runs as the invoking user's own uid:gid, so output files come out owned by the runner user rather than root.

## Design

- Deliberately generic and GitHub-credential-free: this is the batch primitive a caller assembles a workflow around, e.g. a caller's scheduled PR-classification workflow, whose middle job prepares inputs in an earlier job (with GitHub credentials this action never sees) and reads outputs in a later one.
- The runner is assumed to have only bash and docker, and no Go toolchain: jev runs from the prebuilt, static `ghcr.io/pyck-ai/jev-cli` image, which the jev CLI's own pipeline builds, verifies, and publishes.
- Renovate keeps the image digest current through the custom regex manager in `.github/renovate.json5`, which matches the `# renovate:` annotation above the default in `jev-check/action.yml`.
