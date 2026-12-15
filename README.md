# github-actions

<!-- toc
## Contents

- [What is github-actions?](#what-is-github-actions)
- [Getting started](#getting-started)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Status](#status)
- [License](#license)
- [Security](#security)
-->

Shared CI workflows and actions for the pyck-ai repositories.

## What is github-actions?

Every pyck-ai repository that builds images, tidies its GitHub history or cleans up GHCR needs the same pipeline steps. Kept in one place, a fix reaches every repository by bumping one pinned reference instead of by editing copies.

Consumers call the reusable workflows and actions by commit SHA. The workflows are YAML; `ghcr-tidy`, `branch-tidy`, `run-tidy`, `cache-tidy` and `setup-buildx` are bundled TypeScript actions, and the other actions are plain bash or JavaScript.

Out of the box, github-actions includes:

- **`build-image.yml`**: builds a container image by digest, verifies the pushed digest, and only then applies tags. On runners with `runner-init` (the unprivileged runner pool) it builds on the runner's rootless BuildKit through the buildx remote driver, with arm64 built by BuildKit's own emulation; callers configure nothing. Each platform of a component builds in its own matrix leg, with its own build cache refs, and tags are created from all platforms' digests. With `reproducible: true` (that pool only) the same commit gives the same index digest, which the job computes before any tag is created and can compare with a digest pinned in the caller's repository (`pin-task`). Off by default. See its header comment (`.github/workflows/build-image.yml`).
- **`tidy-repo.yml`**: deletes old workflow runs, closes stale issues and PRs, deletes stale branches and deletes caches nobody can read. See its header comment (`.github/workflows/tidy-repo.yml`).
- **`tidy-ghcr.yml`**: runs GHCR retention through the `ghcr-tidy` action. See its header comment (`.github/workflows/tidy-ghcr.yml`).
- **`verify-image`**: runs each pushed image's own `verify.sh` inside that image. See [verify-image/README.md](./verify-image/README.md).
- **`ghcr-tidy`**: plans and applies GHCR retention from a `.github/tidy-ghcr.yml` manifest. See [ghcr-tidy/README.md](./ghcr-tidy/README.md).
- **`branch-tidy`**: deletes the stale branches of a repository, keeping protected, default and open-pull-request branches. See [branch-tidy/README.md](./branch-tidy/README.md).
- **`run-tidy`**: deletes the old workflow runs of a repository, keeping unfinished runs and the newest completed run of each workflow. See [run-tidy/README.md](./run-tidy/README.md).
- **`cache-tidy`**: deletes the Actions caches of closed pull requests and deleted branches and tags, by id, never the default branch's. See [cache-tidy/README.md](./cache-tidy/README.md).
- **`jev-check`**: runs the jev CLI once per input file and writes one result per file. See [jev-check/README.md](./jev-check/README.md).
- **`agent-docs-check`**: keeps agent-facing docs inside their budgets. See [agent-docs-check/README.md](./agent-docs-check/README.md).
- **`docs-check`**: checks a docs folder for sentence-case headings, links to the company guidelines, links to its own repository on github.com, links to source files, em and en dashes, markdownlint findings and the `public` and `draft` front matter flags and internal blocks that keep internal pages off docs.pyck.cloud, and private hosts and environment names in public pages. See [docs-check/README.md](./docs-check/README.md).
- **`public-check`**: checks that a public repository holds nothing internal in any text file: no internal page or block, no reference to a private pyck-ai repository, no internal host or environment name. Each repository runs it in its own CI and a central sweep runs the same code over all of them. See [public-check/README.md](./public-check/README.md).
- **`docs-strip`**: makes the public copy of a docs tree in place: deletes the pages without `public: true` or with `draft: true`, removes the internal blocks and deletes the folders left empty. See [docs-strip/README.md](./docs-strip/README.md).
- **`gate`**: one pass/fail verdict over a workflow's jobs, for a required status check. See [gate/README.md](./gate/README.md).
- **`signed-commit`**: commits the staged changes to a branch through the GraphQL API, so GitHub signs the commit for the GitHub App that owns the token, and fails with `stale=true` when the branch moved since the checkout. See [signed-commit/README.md](./signed-commit/README.md).
- **`s3-cache`**: a drop-in for `actions/cache` that stores the cache on the in-cluster S3 server instead of GitHub's cache service, with the bucket and credentials from the runner pool. See [s3-cache/README.md](./s3-cache/README.md).
- **`setup-go`**: sets up Go, its build and module caches (through `s3-cache`) and its module proxy in one step; installs Go only when the runner's is older than `go.mod` asks for, and falls back to `actions/setup-go` off the pyck runners. See [setup-go/README.md](./setup-go/README.md).
- **`setup-buildx`**: gives a job a buildx builder on any runner; reports the builder the pyck runner image provides and creates nothing there, and otherwise sets one up the way `docker/setup-buildx-action` does with its defaults. See [setup-buildx/README.md](./setup-buildx/README.md).
- **`zizmor`**: installs a pinned zizmor and runs the caller's `task zizmor` to scan workflows and actions for security problems. See [zizmor/README.md](./zizmor/README.md).
- **`gitleaks`**: installs a pinned gitleaks CLI and runs the caller's `task gitleaks` to scan git history for secrets. See [gitleaks/README.md](./gitleaks/README.md).

## Getting started

Consume a workflow or action by pinning a commit SHA:

```yaml
jobs:
  build:
    uses: pyck-ai/github-actions/.github/workflows/build-image.yml@<sha> # v0.1.0
  # or, as a step: uses: pyck-ai/github-actions/verify-image@<sha>
```

The caller owns `concurrency:`: the reusable workflows declare none (see the header comment of `.github/workflows/build-image.yml` for why).

Work on this repository:

```sh
npm ci             # install dependencies
task ci            # run every check CI runs (also needs zizmor, ghalint and gitleaks on PATH)
task generate      # rebuild ghcr-tidy/dist/, branch-tidy/dist/, run-tidy/dist/, cache-tidy/dist/ and setup-buildx/dist/ (committed) after changing their src/
```

Prerequisites: Node.js 22 or later (`engines` in `package.json`; CI runs 24), npm, [go-task](https://taskfile.dev), [zizmor](https://docs.zizmor.sh), [ghalint](https://github.com/suzuki-shunsuke/ghalint) and [gitleaks](https://github.com/gitleaks/gitleaks) (versions in `zizmor/action.yml` and `gitleaks/action.yml`; CI takes ghalint from the runner image, version in the runner image repository). `task check` runs the Node checks alone. Run `task --list` for every other command. For the inputs and behaviour of one action, see the README in its directory: [verify-image](./verify-image/README.md), [ghcr-tidy](./ghcr-tidy/README.md), [branch-tidy](./branch-tidy/README.md), [run-tidy](./run-tidy/README.md), [cache-tidy](./cache-tidy/README.md), [jev-check](./jev-check/README.md), [agent-docs-check](./agent-docs-check/README.md), [docs-check](./docs-check/README.md), [docs-strip](./docs-strip/README.md), [public-check](./public-check/README.md), [s3-cache](./s3-cache/README.md), [setup-go](./setup-go/README.md), [setup-buildx](./setup-buildx/README.md), [zizmor](./zizmor/README.md), [gitleaks](./gitleaks/README.md).

## Documentation

- `.github/workflows/build-image.yml`, `.github/workflows/tidy-repo.yml`, `.github/workflows/tidy-ghcr.yml`: header comments own the contract of each reusable workflow.
- [verify-image](./verify-image/README.md), [ghcr-tidy](./ghcr-tidy/README.md), [branch-tidy](./branch-tidy/README.md), [run-tidy](./run-tidy/README.md), [cache-tidy](./cache-tidy/README.md), [jev-check](./jev-check/README.md), [agent-docs-check](./agent-docs-check/README.md), [docs-check](./docs-check/README.md), [docs-strip](./docs-strip/README.md), [public-check](./public-check/README.md), [gate](./gate/README.md), [signed-commit](./signed-commit/README.md), [s3-cache](./s3-cache/README.md), [setup-go](./setup-go/README.md), [setup-buildx](./setup-buildx/README.md), [zizmor](./zizmor/README.md), [gitleaks](./gitleaks/README.md): inputs, behaviour and design of each action.
- [registry](./registry/README.md): the shared TypeScript registry core that `ghcr-tidy` and `branch-tidy` bundle.
- [tidy-core](./tidy-core/README.md): the shared TypeScript plumbing (inputs, output, step summary, API-client factory, test fake) that `branch-tidy`, `run-tidy` and `cache-tidy` bundle.
- `ghcr-tidy/src/cli.ts`: `ghcr-tidy` flags and exit codes.
- `Taskfile.yml`: the checks every change must pass (`task ci`; `.github/workflows/ci.yml` runs its parts as parallel jobs), including the committed-bundle check.
- `.github/renovate.json5`: how dependency and image digests are kept current.

## Contributing

- [CONTRIBUTING.md](https://github.com/pyck-ai/.github/blob/main/.github/CONTRIBUTING.md): start here (the organization default).
- [AGENTS.md](./AGENTS.md): read this first if you are an AI coding agent.

## Status

Version 0.1.0, pre-1.0: pin by SHA, not by branch. The repository is not published to npm.

## License

Functional Source License 1.1, ALv2 Future License (`LICENSE`, FSL-1.1-ALv2).

## Security

See the [organization security policy](https://github.com/pyck-ai/.github/blob/main/.github/SECURITY.md) for how to report a vulnerability.
