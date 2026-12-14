# setup-buildx

<!-- toc
## Contents

- [Usage](#usage)
- [Inputs and outputs](#inputs-and-outputs)
- [How it decides](#how-it-decides)
- [Migrating](#migrating)
- [Behaviour](#behaviour)
- [Development](#development)
-->

Gives a job a buildx builder on any runner. A workflow uses this action instead of `docker/setup-buildx-action`, and the same workflow then runs on the pyck runners and on GitHub-hosted runners.

A JavaScript action (`using: node24`) whose bundle is committed in `dist/`. The setup path is `docker/setup-buildx-action` with every input at its default, built on the same npm library, `@docker/actions-toolkit`. The detection of a builder that already exists is the only code of our own. Where the code comes from is in [docs/sources.md](../docs/sources.md).

On the pyck runners the runner image provides the builder: `BUILDX_BUILDER` names it, and it is a buildx remote-driver builder on the rootless BuildKit of the pod. The action only reports it; it creates and downloads nothing. On any other runner the action sets up a `docker-container` builder, as `docker/setup-buildx-action` does, with the buildx that GitHub-hosted runners have installed.

## Usage

```yaml
steps:
  - uses: actions/checkout@<sha>
  - id: buildx
    uses: pyck-ai/github-actions/setup-buildx@<sha>
  - uses: docker/build-push-action@<sha>
    with:
      builder: ${{ steps.buildx.outputs.name }}
      context: .
      push: false
```

`builder` is optional on a runner whose builder is already the current one, but passing the output makes the build use the builder this step prepared on both paths.

## Inputs and outputs

The action has no inputs: the two paths need none, and a driver or a BuildKit flag for the fallback belongs to a workflow that sets buildx up itself. `setup-buildx/action.yml` owns the outputs, which are the ones `docker/setup-buildx-action` documents and not deprecated:

- `name` is the builder's name: `BUILDX_BUILDER` on a pyck runner, a generated `builder-<uuid>` elsewhere.
- `driver` is the builder's driver: `remote` on a pyck runner, `docker-container` elsewhere.
- `platforms` is the platforms of the builder's nodes, comma separated.
- `nodes` is the builder's nodes as JSON.

## How it decides

1. **Detect.** The builder is already set up when `BUILDX_BUILDER` is set and `docker buildx inspect "$BUILDX_BUILDER"` succeeds (the toolkit's `Builder.exists`). The runner pool sets the variable in the runner's environment; the `env` context of a workflow does not hold that environment, so only code in the action can read it. The action sets the outputs from `docker buildx inspect` and stops.
2. **Set up.** In every other case (the variable is unset or empty, or buildx does not know that builder) the action runs upstream's path: it prints the Docker info, installs the latest buildx from the GitHub Releases only when `docker buildx` is not available, pulls `moby/buildkit:buildx-stable-1`, runs `docker buildx create --driver docker-container --use` with upstream's default BuildKit flags, boots the builder with `docker buildx inspect --bootstrap` and sets the outputs.

## Migrating

From the three lines that set up the rootless BuildKit by hand:

```yaml
- run: runner-init --wait buildkit 180
- run: docker buildx create --name remote --driver remote --use "$BUILDKIT_HOST"
- run: docker buildx inspect --bootstrap
```

use the one step above. The builder is no longer created by the job, so a job that named it `remote` reads the name from `steps.<id>.outputs.name` instead.

From `docker/setup-buildx-action`: replace its `uses:` line. The action takes none of its inputs, so a workflow that sets `driver-opts`, `buildkitd-flags`, `platforms` or `name` keeps `docker/setup-buildx-action` for the runners where it needs them, or drops the input. On the pyck runners those settings belong to the image's builder: `network=host` and insecure entitlements are the runner's daemon's, not a job's.

## Behaviour

- A job on the pyck runners downloads nothing here, and neither does one on a GitHub-hosted runner, which has buildx installed. The BuildKit image is pulled on the fallback path only.
- The action does not wait for BuildKit and does not call `runner-init`: the runner image's job-started hook already waits for it before the first step.
- The runner's builder is not removed at the end of the job: it belongs to the pod and goes with it. The action saves no state on that path, so the post step does nothing. The fallback builder is removed by the post step, as upstream does; a failed removal is a warning.
- A builder that cannot be created or booted fails the step with buildx's own error message.
- This has not run on a real runner yet; the first workflow that uses the action confirms it. It depends on the runner image setting `BUILDX_BUILDER`, which the runner image repository writes.

## Development

`dist/` is committed, minified (`ncc build -m`, because the toolkit makes the unminified bundle 5 MB) and `task ci` fails when it is stale: after changing `src/` or a dependency, run `task generate` and commit `dist/`. The tests mock the toolkit and `@actions/core`; none runs docker. A new version of `@docker/actions-toolkit` reaches the action through Renovate, which rebuilds `dist/`. When upstream's `src/main.ts` changes in a way that matters here, compare it with `src/main.ts` (`setup-buildx/src/main.ts`) and move the commit named in [docs/sources.md](../docs/sources.md).
