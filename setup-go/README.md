# setup-go

<!-- toc
## Contents

- [Usage](#usage)
- [Inputs and outputs](#inputs-and-outputs)
- [How it decides](#how-it-decides)
- [Cache keys](#cache-keys)
- [A repository with many modules](#a-repository-with-many-modules)
- [Off the pyck runners](#off-the-pyck-runners)
- [Behaviour](#behaviour)
-->

Sets up Go on the pyck runners in one step: the Go version, the build cache, the shared module cache and the module proxy. A workflow uses this action instead of `actions/setup-go` plus a cache step plus `GOPROXY` and `GOPRIVATE` settings.

A composite action over [`s3-cache`](../s3-cache/README.md) and `actions/setup-go` (pinned by commit in [`action.yml`](./action.yml)). The logic is in three scripts: [`env.sh`](./env.sh) (runner and proxy), [`go-version.sh`](./go-version.sh) (is the runner's Go enough) and [`keys.sh`](./keys.sh) (the cache keys). The inputs and outputs are declared in `action.yml`.

The runner pool provides the cache server, its key pair and the proxy as environment variables (`PYCK_RUNNER`, `PYCK_CACHE_*`, `PYCK_GOPROXY`, `PYCK_GOPRIVATE`), so the workflow passes no secret.

## Usage

A repository with one module:

```yaml
steps:
  - uses: actions/checkout@<sha>
  - uses: pyck-ai/github-actions/setup-go@<sha>
  - run: go test ./...
```

That restores the build cache and the module cache, and saves each in the job's post step when its exact key did not exist.

pyck's own pattern, one job that fills the module cache and many jobs that only read it. The save job:

```yaml
go-modcache:
  runs-on: [pyck-ai, firecracker, light]
  steps:
    - uses: actions/checkout@<sha>
    - uses: pyck-ai/github-actions/setup-go@<sha>
      with:
        go-version-file: go.work
        modcache: save
        modcache-dependency-path: |
          go.work
          **/go.sum
          !backend/.patched/**
        # Runs only on a miss, in the workspace, before the save.
        download-command: |
          git config --global --add safe.directory "$(pwd)"
          task patch:temporal-server
          go mod download
```

Each of the 22 jobs that compile waits for it (`needs: [go-modcache]`) and restores:

```yaml
lint:
  needs: [go-modcache]
  strategy:
    matrix:
      module: ${{ fromJson(needs.discover.outputs.modules) }}
  steps:
    - uses: actions/checkout@<sha>
    - uses: pyck-ai/github-actions/setup-go@<sha>
      with:
        go-version-file: go.work
        modcache: restore
        modcache-dependency-path: |
          go.work
          **/go.sum
          !backend/.patched/**
        cache-key-prefix: ${{ matrix.module }}
        cache-dependency-path: ${{ matrix.module }}/go.sum
        variant: lint
```

## Inputs and outputs

[`action.yml`](./action.yml) owns the inputs, their defaults and the outputs. What it does not say:

- `modcache` has three values. `restore-save` (default) restores the module cache in this step and saves it in the post step when the exact key did not exist: one step, for a repository without a split into jobs. `restore` only restores, through the node-local read cache when the pool has one (`PYCK_CACHE_READ_ENDPOINT`): all jobs read one entry, so it crosses the cache server's link once per node, not once per job. `save` is for the one job per run that makes the entry: it looks the key up (nothing is downloaded on a hit), and on a miss restores the best other entry (through the cache server, not the read cache), runs `download-command` and saves. That job caches no build cache.
- The module key does not include the commit, so one entry serves every push of a ref until a go.sum changes. The build cache key does, so every push saves a new entry that the next push restores.
- `modcache-dependency-path` must hash the same before and after `download-command`: leave out files the command generates, as the `!backend/.patched/**` line does above.
- `download-command` runs with `bash -eo pipefail`, in the workspace, with the Go the action set up and `GOTOOLCHAIN` unset: if the file it reads asks for a newer Go than the image has, the toolchain is downloaded into GOMODCACHE and so saved with the modules. A failed command only warns; nothing is saved, and the jobs download what they lack.
- `cache-hit` is the build cache and `modcache-hit` the module cache, with the values of [s3-cache](../s3-cache/README.md#inputs-and-outputs). In `modcache: save`, `modcache-hit` is `true` when the entry existed and nothing was downloaded.

## How it decides

1. **Runner.** `PYCK_RUNNER=firecracker` marks a pyck runner. Without it, see [Off the pyck runners](#off-the-pyck-runners).
2. **Go version.** [`go-version.sh`](./go-version.sh) reads `go-version-file` (`go.mod` by default, or `go.work`), takes its `toolchain` line, or its `go` line without one, and compares it with the runner's Go. When the runner's is as new, it is used as it is. Otherwise `actions/setup-go` installs the version, with `cache: false` because `s3-cache` caches instead. A pre-release on either side (`1.28rc1`) counts as not satisfied, so `actions/setup-go` decides.
3. **Directories.** `go env GOCACHE` and `go env GOMODCACHE`, run in the runner's temp directory with `GOTOOLCHAIN=local`. Inside a module whose `go.mod` asks for a newer Go than the image has, `go env` would first download that toolchain into GOMODCACHE as read-only files; the module cache restore then fails on every one of them ("Cannot open: File exists", tar exit 2), the entry counts as a miss, and each job downloads and uploads 1 to 2 GB for nothing. pyck measured this on all 7 jobs it sampled from runs on 2026-11-24 to 27 ([`.github/actions/go-cache/action.yml`](https://github.com/pyck-ai/pyck/blob/main/.github/actions/go-cache/action.yml)).
4. **Proxy.** `GOPROXY` is `PYCK_GOPROXY`, or the Go default `https://proxy.golang.org,direct`, and `GOPRIVATE` is `PYCK_GOPRIVATE`; each only when the workflow did not set it. `GOPRIVATE` alone is enough for private modules: `go help private` says `GONOPROXY` and `GONOSUMDB` "override GOPRIVATE for the specific decision", so a module that matches `GOPRIVATE` skips the proxy and the checksum database by default. Go has no `GONOSUMCHECK`. The proxy does not serve private modules, and `direct` needs git credentials the workflow provides.
5. **Caches.** Two `s3-cache` calls, below.

## Cache keys

Both shapes are the ones [`scripts/go-cache-prune.sh`](https://github.com/pyck-ai/pyck/blob/main/scripts/go-cache-prune.sh) parses: the module ends at the first `@`, the ref ends at the last `:` (git forbids `:` in a ref name).

| Entry      | Key                                                         | Restore keys, in order                                                       |
| ---------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| GOCACHE    | `go-<cache-key-prefix>/<variant>@<ref>:<go.sum hash>-<sha>` | own ref with the hash, own ref, default branch with the hash, default branch |
| GOMODCACHE | `go-modcache/<scope>@<ref>:<dependency hash>`               | default branch with the hash, own ref, default branch                        |

- `<ref>` is the branch name with `,` replaced by `_`, because `runs-on/cache` rejects a comma in a key. The default branch comes from `github.event.repository.default_branch`.
- The variant sits in the module segment on purpose: the prune script groups entries by hash, module and ref, so a suffix after the `:` would merge variants. Jobs that compile with different flags (`go test -race -cover` against `golangci-lint`) fill disjoint GOCACHE contents, because Go keys every compile action by its build flags; one shared key lets the last writer win.
- The commit sha makes every push a new GOCACHE key. The cache saves only when the exact key is missing, so without it a branch would save once per go.sum and every later push would restore that old entry.
- Entries are per repository: the bucket path is `cache/<repository>/<version hash>/<key>`. Any ref reads any other ref's entries of the same repository, as [s3-cache](../s3-cache/README.md#isolation) says.

Nothing expires entries. pyck's prune script keeps the newest entry per module, variant and ref, ages branch entries out and deletes a branch's entries when its pull request closes. It lists one repository's prefix (`GITHUB_REPOSITORY`, default `pyck-ai/pyck`), the bucket connection and the `go-` key shape are in the script, and its workflow lives in pyck. For another repository to use `setup-go` with eviction, the script needs a home that is not pyck: this repository, as a reusable workflow that takes the repository as input and lists every repository prefix of the bucket. Until then, an entry of another repository is never evicted.

## A repository with many modules

`cache-key-prefix` is the module directory and `cache-dependency-path` its go.sum, so each module has its own build cache entry, and `variant` separates lint from test. One `modcache` entry serves all of them: two modules of a workspace differ by little of their downloads (pyck measured 32 MB of 2.7 GB raw), so storing the downloads in each build entry would upload and download the same files over and over.

## Off the pyck runners

Without `PYCK_RUNNER=firecracker` (`ubuntu-latest`, a fork's runner) the action runs `actions/setup-go` with its own cache (`cache: true`) and sets `GOPROXY` to the Go default `https://proxy.golang.org,direct` when the workflow has none. It does not set `GOPRIVATE`, uses no S3 and ignores `modcache`, `variant` and the key inputs. `go-version` and `cache-hit` come from `actions/setup-go`; `modcache-hit` is empty.

## Behaviour

- A cache server problem never fails the job: see [s3-cache](../s3-cache/README.md#behaviour). Without a key pair (a fork's pull request on a pool that withholds it), each cache warns and the job runs without it.
- The three scripts fail the step on a setup mistake: a `go-version-file` that does not exist or has no `go` line, a `cache-key-prefix`, `variant` or `modcache-scope` with a character outside letters, digits, `.`, `_`, `/` and `-`, or an unknown `modcache` value.
- The module cache step is an `s3-cache` call inside this composite action. Its post step (the save in `restore-save`) runs when the job ends, like any composite's nested post step. This has not run on a real runner yet; the first workflow that uses the action confirms it.
- `s3-cache` is referenced by commit sha from `pyck-ai/github-actions`, so a change to `s3-cache` reaches `setup-go` by bumping the sha in [`action.yml`](./action.yml) (all four calls, the test checks they are equal).
