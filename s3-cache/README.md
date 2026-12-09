# s3-cache

<!-- toc
## Contents

- [Usage](#usage)
- [Inputs and outputs](#inputs-and-outputs)
- [Examples](#examples)
- [Isolation](#isolation)
- [Behaviour](#behaviour)
- [Why runs-on/cache](#why-runs-oncache)
-->

A drop-in for `actions/cache` that stores the cache on the pyck runners' in-cluster S3 server instead of GitHub's cache service. The runners measured about 13 MB/s from GitHub's service; the in-cluster server is RustFS on local NVMe in the same cluster.

A composite action over [runs-on/cache](https://github.com/runs-on/cache) (the pinned commit is in [`action.yml`](./action.yml)). The settings check is [`check.sh`](./check.sh). Use it instead of `actions/cache` and instead of the `cache:` input of `setup-node`, `setup-go` and `setup-python`.

## Usage

```yaml
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: ~/.npm
    key: npm-${{ runner.os }}-${{ hashFiles('package-lock.json') }}
    restore-keys: |
      npm-${{ runner.os }}-
```

The step restores the cache, and the job's post step saves it when the job succeeds and the exact key did not exist. The runner pool provides the cache server, the bucket and the key pair as environment variables, so the step passes no secret. Only runners inside the pyck cluster can reach the endpoint; on any other runner the step warns and the job runs without a cache.

When you use this action, turn the built-in cache off, or both caches run: `cache: false` on `actions/setup-go`, no `cache:` on `actions/setup-node` and `actions/setup-python`.

## Inputs and outputs

[`action.yml`](./action.yml) owns the inputs, their defaults and the outputs. What it does not say:

- `endpoint`, `bucket`, `access-key-id` and `secret-access-key` default to empty, and an empty input falls back to the runner pool's variable: `PYCK_CACHE_ENDPOINT`, `PYCK_CACHE_BUCKET`, `PYCK_CACHE_ACCESS_KEY_ID` and `PYCK_CACHE_SECRET_ACCESS_KEY`. An input wins. [`check.sh`](./check.sh) reads them, because the `env` context of a workflow does not hold the runner's own environment. No default is baked into the action, see [Isolation](#isolation). When one is still missing (a runner outside the pool, with no input), the action warns and does nothing.
- `mode: restore` and `mode: save` are `actions/cache/restore` and `actions/cache/save`: restore in one job, save in another, or save even when a later step fails. `restore-keys` and `lookup-only` do not apply to `save`.
- `cache-hit` is `true` on an exact match, `false` on a `restore-keys` match, and empty on a miss, as in `actions/cache`. `cache-matched-key` is set in `mode: restore` only, because the combined `runs-on/cache` action has no such output.
- `read-endpoint` (default `PYCK_CACHE_READ_ENDPOINT`, which may be unset) is the node-local read cache, used only for a restore in `mode: restore` that downloads. Saves, `lookup-only` and `mode: restore-save` use `endpoint`. The read cache is an nginx in front of the cache server that caches presigned object GETs and nothing else: a listing (how an entry is found), a save and a GET signed in headers pass through to the server. Many jobs on one node that restore the same entry then cross the server's link once, not once per job. A piece is served for an hour after it was fetched, even when the entry was deleted meanwhile; entries are written once, so that is harmless. The design is `infrastructure/gha-cache-node` in pyck-ai/deployment.
- `endpoint` is also the knob for another cache server; it needs a bucket and credentials of its own.

## Examples

Each example is the whole cache step plus what it is for. For Go, prefer [setup-go](../setup-go/README.md), which does all of this in one step.

Go, with `go.sum` as the key. `go env` runs after `setup-go`, so `GOCACHE` and `GOMODCACHE` are the real paths:

```yaml
- uses: actions/setup-go@<sha>
  with:
    go-version-file: go.mod
    cache: false # this action caches instead
- id: go
  run: |
    echo "build=$(go env GOCACHE)" >> "$GITHUB_OUTPUT"
    echo "mod=$(go env GOMODCACHE)" >> "$GITHUB_OUTPUT"
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: |
      ${{ steps.go.outputs.build }}
      ${{ steps.go.outputs.mod }}
    key: go-${{ runner.os }}-${{ hashFiles('**/go.sum') }}-${{ github.sha }}
    restore-keys: |
      go-${{ runner.os }}-${{ hashFiles('**/go.sum') }}-
      go-${{ runner.os }}-
```

The `github.sha` suffix makes every push a new key: the action saves only when the exact key is missing, so without it a branch saves once per `go.sum` and later pushes restore that old entry. pyck's own go-cache action explains the key shape in full: [`.github/actions/go-cache/action.yml`](https://github.com/pyck-ai/pyck/blob/main/.github/actions/go-cache/action.yml).

bun, keyed on the lockfile; `bun install` runs after the restore and finds its packages in the cache:

```yaml
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: ~/.bun/install/cache
    key: bun-${{ runner.os }}-${{ hashFiles('**/bun.lock', '**/bun.lockb') }}
    restore-keys: |
      bun-${{ runner.os }}-
- run: bun install --frozen-lockfile
```

npm, instead of `setup-node` with `cache: npm`; `npm ci` reads `~/.npm`:

```yaml
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: ~/.npm
    key: npm-${{ runner.os }}-${{ hashFiles('**/package-lock.json') }}
    restore-keys: |
      npm-${{ runner.os }}-
- run: npm ci
```

Gradle:

```yaml
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: |
      ~/.gradle/caches
      ~/.gradle/wrapper
    key: gradle-${{ runner.os }}-${{ hashFiles('**/*.gradle*', '**/gradle-wrapper.properties', '**/gradle.lockfile') }}
    restore-keys: |
      gradle-${{ runner.os }}-
```

Playwright browsers, keyed on the lockfile that pins the Playwright version. Run `playwright install` after the restore: it skips a browser that is already there and still installs the system dependencies (`--with-deps`):

```yaml
- uses: pyck-ai/github-actions/s3-cache@<sha>
  with:
    path: ~/.cache/ms-playwright
    key: playwright-${{ runner.os }}-${{ hashFiles('**/package-lock.json', '**/bun.lock') }}
- run: npx playwright install --with-deps chromium
```

## Isolation

This repository is public, so the action carries no endpoint, bucket or credential: the runner pool provides them, or the caller passes them. Whoever holds the access key can read and write every entry in its bucket:

- An entry is stored at `cache/<repository>/<version hash>/<key>`, and a lookup lists that prefix. The repository segment comes from the job's `GITHUB_REPOSITORY`, which a step in the job can change. It separates repositories by convention, not by access control. There is no branch or pull request scoping either, unlike `actions/cache`: any ref reads the entries of any other ref in the same bucket, and a job with the key can overwrite what the default branch restores.
- So isolation is by credential and bucket. A pool for another organization sets its own `PYCK_CACHE_*` variables, a key that is allowed on that bucket only, and never holds the pyck-ai key. A repository may also pass its own through the inputs.

Two things must be true before the customer organization is isolated from pyck-ai's caches:

1. The pyck-ai key pair must not be readable by customer jobs. Today pyck hard-codes it in `.github/actions/go-cache/action.yml` and in a prune script. Both sit in a private repository, but any job that can read that repository reads the pair. The pool's variables replace the copies; rotate the key when it was ever visible to a customer-facing job. A job on a pyck pool can read the pool's key from its environment, so the pools must not be shared with customer jobs.
2. The cache server needs a second bucket and a second key whose policy is limited to it. That is deployment work (`infrastructure/gha-cache` in pyck-ai/deployment), not part of this repository. Until it exists, a pyck-projects repository cannot use this action without sharing pyck-ai's bucket.

## Behaviour

A cache server problem does not fail the job. These are the lines of runs-on/cache at the pinned commit `88d90644011a3a9957fd141a106f5a94f9794203` (v5.0.7) the claim rests on:

- A failed list, download or extract is logged and treated as a miss: `src/custom/cache.ts:157-169` (`core.warning`, then `return undefined`), and a failed list of one prefix goes on to the next: `src/custom/backend.ts:130-135`.
- A failed upload is a warning: `src/custom/cache.ts:237-245`, and `src/saveImpl.ts:95-97`. Uncaught upload errors are turned into warnings too: `src/saveImpl.ts:18`.
- What still fails the step is an invalid key or path (`src/custom/cache.ts:38-58`, `src/restoreImpl.ts:104-105`) and `fail-on-cache-miss: true` (`src/restoreImpl.ts:74-78`). The action marks its runs-on/cache steps `continue-on-error`, so an invalid key does not fail the job either. `fail-on-cache-miss: true` keeps its failure, because the step is then not `continue-on-error`.
- `lookup-only` and `fail-on-cache-miss` are inputs of the combined action and of `restore`: `restore/action.yml:18-25` and `action.yml:21-28`. `restore` also has the `cache-matched-key` output (`restore/action.yml:31-32`); the combined action has only `cache-hit` (`action.yml:37-39`). `save` has `path`, `key` and the upload and OS options only (`save/action.yml`).
- The save skips when the restored key equals the primary key: `src/saveImpl.ts:53-58`. The post step runs only when the job succeeded: `post-if: "success()"` in `action.yml:44`.

Not covered by those lines: an endpoint that does not answer at all. The AWS SDK's own retries and timeouts apply, and the step can take long before it gives up. Set `timeout-minutes` on the step in a repository that may run outside the cluster.

Nothing here expires an entry. The server needs a lifecycle rule or a prune job, as pyck's `scripts/go-cache-prune.sh` does for the Go cache.

## Why runs-on/cache

The bucket variables and the empty `RUNS_ON_RUNNER_NAME` are what pyck's go-cache action already runs with; the reasoning is in the comments of its cache step: [`.github/actions/go-cache/action.yml`](https://github.com/pyck-ai/pyck/blob/main/.github/actions/go-cache/action.yml). In short, `RUNS_ON_RUNNER_NAME` is set to the empty string because runs-on/cache otherwise deletes the `AWS_*` variables, taking them for stale credentials of the RunsOn platform (`src/custom/backend.ts:30-35`). `RUNS_ON_S3_FORCE_PATH_STYLE` is `true` because RustFS is addressed by path, and the region is a placeholder the SDK requires (`src/custom/backend.ts:40-44`).
