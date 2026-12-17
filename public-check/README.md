# public-check

<!-- toc
## Contents

- [Usage](#usage)
- [When it runs](#when-it-runs)
- [What it checks](#what-it-checks)
- [The Go module path exception](#the-go-module-path-exception)
- [The allow file](#the-allow-file)
- [Output](#output)
- [Reusing it](#reusing-it)
-->

Checks that a public repository holds nothing internal, in every tracked text file: no internal page, no internal block, no reference to a pyck-ai repository that is not public, no host, address or environment name of ours that is not public, and no file below the docs folder that the public copy would drop. It is separate from [docs-check](../docs-check/README.md) (the documentation rules: headings, links, dashes) so that every repository can run it in its own CI, and a central sweep can run the same code over all public repositories.

A plain JavaScript action (`node24`, no dependencies, no build step). The script is `public-check/check.mjs`; its header owns the local invocation. The rules are plain functions in `public-check/public-repo.mjs` and `public-check/privacy.mjs`, which other code imports. It imports the page flag and internal marker parsers from [docs-strip](../docs-strip/README.md) (`docs-strip/strip.mjs`), so the strip and this check cannot disagree; `uses:` fetches the whole repository at the pinned commit, so those files are there.

## Usage

In a repository's own CI:

```yaml
- uses: actions/checkout@<sha>
- uses: pyck-ai/github-actions/public-check@<sha>
  with:
    repo-visibility: ${{ github.event.repository.visibility }} # optional, the event payload says it too
    public-skip: tests/fixtures # optional
    privacy-allow: .github/privacy-allow.txt # optional
    token: ${{ github.token }} # optional, for the GitHub API calls
```

On a tree that a public mirror publishes (a private repository's job that makes the copy first):

```yaml
- uses: pyck-ai/github-actions/docs-strip@<sha>
  with:
    path: mirror-tree
- uses: pyck-ai/github-actions/public-check@<sha>
  with:
    path: mirror-tree
    repo-visibility: public # the job runs in a private repository, the tree goes to a public one
    token: ${{ github.token }}
```

Locally:

```sh
node public-check/check.mjs [path] --public-repo [--json]
```

| Input             | CLI                | Default | Meaning                                                                                                                                                                                                                                      |
| ----------------- | ------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`            | first argument     | `.`     | Folder to check, relative to the workspace: a checkout, or the tree of a mirror.                                                                                                                                                             |
| `docs-root`       | `--docs-root`      | `docs`  | Docs folder below `path`. Every page there must be `public: true`, and every file there that is not Markdown must be linked from a public page. A folder that does not exist means those rules do not apply.                                 |
| `repo-visibility` | `--public-repo`    | empty   | `public` switches the check on (the CLI flag is the same); any other value switches it off. Empty means the event payload. See [When it runs](#when-it-runs).                                                                                |
| `repo`            | `--repo`           | empty   | The `owner/name` that the tree is a copy of, when it is public and may name itself. Empty means `GITHUB_REPOSITORY`, unless `repo-visibility` is `public`, which names none.                                                                 |
| `public-repos`    | `--public-repos`   | empty   | Comma separated pyck-ai repositories known to be public (`name` or `pyck-ai/<name>`), the answer when the GitHub API is not reachable, and the way to accept a repository that is private on purpose (a documented exception).               |
| `public-skip`     | `--public-skip`    | empty   | Comma separated path prefixes, relative to `path`, that are not read: test fixtures and tests that hold bad examples on purpose.                                                                                                             |
| `privacy-allow`   | `--privacy-allow`  | empty   | File of extra public hosts, addresses and names; see [the privacy rules](#what-it-checks).                                                                                                                                                   |
| `privacy-deny`    | `--privacy-deny`   | empty   | File of extra private words (one word or `/regex/` per line, whole words, case-insensitive). Keep it private to the repository.                                                                                                              |
| `allow-file`      | `--allow-file`     | empty   | File of temporary exceptions for named private repositories; see [The allow file](#the-allow-file). May lie outside `path`.                                                                                                                  |
| `token`           | `GITHUB_TOKEN` env | empty   | Token for the GitHub API calls, which need only read access to public repository metadata. Empty means `GITHUB_TOKEN` or `GH_TOKEN` of the environment, then unauthenticated calls (which the API rate-limits: a refused call is a finding). |
| `json`            | `--json`           | `false` | Print one JSON document instead of text lines. See [Output](#output).                                                                                                                                                                        |

Exit codes: 0 nothing found (or the mode is off), 1 a finding, 2 a bad path, file or option, or no text file to read.

## When it runs

The check is on when the repository is public, and off otherwise (it prints `public-check: not a public repository, nothing checked` and exits 0, so a workflow can run it everywhere):

| Way to say it                                                      | Effect                                                                                                                                  |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `--public-repo` (CLI), input `repo-visibility: public`             | on; the tree is public even when the job runs in a private repository (a mirror)                                                        |
| input `repo-visibility` with another value                         | off                                                                                                                                     |
| neither, with `GITHUB_EVENT_PATH` set (every workflow run sets it) | on when the event payload says `visibility: public` or `private: false`; so a workflow needs no input, and a run outside Actions is off |

## What it checks

It reads every text file of the tree: when `path` is the root of a git work tree, the files `git add -A` would publish (tracked and untracked, not ignored), otherwise (no git, or a folder below the root, which git may ignore) every file below `path` except `.git` and `node_modules`; minus `public-skip`. A run that reads no file at all (an empty folder, or everything skipped) exits 2: it proves nothing. Symlinks, binary files (a NUL byte in the first 8 KiB) and files over 5 MiB are not read; each binary or large file is named on one line (`public-check: <file> not read: <why>`, and `skipped` in `--json`), which is no failure. A finding is `file:line: <check>: <message>`, with `file` relative to `path`. There are three checks.

**`public-repo`**

- **Pages below `docs-root`.** Every page says `public: true` and is no draft. A page with `public: false`, no `public` key or `draft: true` is a finding, whatever folder it sits in.
- **Other Markdown files.** A `README.md`, `AGENTS.md` or any Markdown file outside `docs-root` has no front matter to ask for. It is a finding only when it says `public: false` or `draft: true`, or has a malformed flag.
- **Internal blocks.** Any marker of an internal block, in any Markdown file, is a finding. The stripper removes the blocks before a copy is published, so a repository that still holds one is not ready to be public. Markers inside a code fence are text. A malformed marker is a finding too.
- **Links to internal pages.** A relative link from a Markdown file to a Markdown file that is a finding by the rules above is a finding. A link inside an internal block is no cover here: the block is itself a finding.
- **References to private repositories, in every text file.** A pyck-ai repository is referenced by a URL (`github.com/pyck-ai/<repo>` over https or ssh, `raw.githubusercontent.com/pyck-ai/<repo>`, `api.github.com/repos/pyck-ai/<repo>`, `repos/pyck-ai/<repo>`, `repo:pyck-ai/<repo>`, `pkg:github/pyck-ai/<repo>`), by a git remote (`git@github.com:pyck-ai/<repo>.git`), or bare as `pyck-ai/<repo>` in prose, a comment, a `uses:` line or a configuration value. Code fences and comments are read like prose. `ghcr.io/pyck-ai/<image>` (an image) and `@pyck-ai/<package>` (an npm scope) are not references. A reference is a finding unless the repository is public. The repository itself (`GITHUB_REPOSITORY` or `--repo`) and the names in `public-repos` count as public without asking. Every other repository is asked once of `https://api.github.com/repos/pyck-ai/<repo>`, with the token and without it when the token is refused with 401. `private: false` is public; `private: true` and 404 (private or absent) are not. **Any other result, or no answer, is a finding that names `public-repos`**: the check denies when it is unsure and never retries. Two owner-approved exceptions, both named in the code and listed below: Go module paths and issue ids.

**`privacy`** reads every text file for private names; the allow and deny lists apply as usual.

- **Hosts.** Any host name under `pyck.cloud`, `pyck.dev`, `pyck.ai` or `pyck.io`, at any depth, in any case, also inside a URL, fails unless it is on the allow list. Built in: `docs.pyck.cloud` (our public docs site), `eu.pyck.cloud`, `ips.pyck.cloud`, `barcodes.pyck.cloud`, `demo.pyck.cloud`, `_pyck.pyck.cloud` and `debug.pyck.cloud`, and the error domains of our services (`api.pyck.ai` and one label in front of it). A percent-escape is not part of a name: `https%3A%2F%2Fdocs.pyck.cloud` names `docs.pyck.cloud`. Any host below `ts.net` (a Tailscale machine) fails; it is never public.
- **Addresses.** An email address at one of those domains fails unless it is on the allow list. Built in: `support@pyck.io` and `hello@pyck.ai`.
- **Environment and cluster names.** `pyck-` followed by `dev`, `test`, `prod`, `demo`, `nonprod` or `staging` as a name (a suffix such as `pyck-prod-sample` counts), any name that contains `nonprod`, and any lowercase name that starts with `eu-` (cloud region codes such as `eu-west-1` pass).
- **`privacy-allow` and `privacy-deny`.** A file of extra public hosts, addresses and names, one per line, `#` starts a comment (a line with `@` is an address, a line with `.` a host, any other line an exact name that the patterns above would flag). A file of extra private words or `/regex/` entries, matched as whole words. Entries are exact: an allowed `x.pyck.cloud` does not allow `y.x.pyck.cloud`.

**`docs-files`** (only when `docs-root` exists). Every file below `docs-root` that is not Markdown must be linked from a page with `public: true` (a relative link or image, read as the public copy shows the page: a link inside an internal block does not count). Else [docs-strip](../docs-strip/README.md) deletes it from the public copy, and the check says so: link it from a public page, move it out of the docs folder, or delete it. A symlink there is a finding too. It is the same rule the strip applies (`orphanFiles` in `docs-strip/strip.mjs`), so a tree that passes here is a tree the strip leaves alone.

## The two exceptions

Both are owner decisions, and both are narrow. The check does not count exempt references: they are no finding, so neither the text output nor `--json` lists them.

### A: Go module paths (temporary)

A Go module or import path such as `github.com/pyck-ai/<repo>/<package>` names a private repository, but the Go tool needs it spelled so, and the public mirror still holds Go code that imports modules of the private monorepo under that name. The same path stands in the banners of generated files (`.bruno` YAML, `.postman` JSON, `.graphql`, `.golangci.toml`, `gqlgen.yml`, `.proto` comments). Until the mirror does not, these paths are no finding.

The exception is one function, `isGoModulePath` in `public-check/public-repo.mjs`, called from one place. **It is temporary.** It ends with the work on `replace` directives in `go.mod` plus a filter on the public mirror; when that lands, delete the function and its call, and a Go module path fails like any other reference. A path is exempt only when it is not a URL (no scheme such as `https://`, no `git@`), is no GitHub section (`/pull/3`, `/blob/...`) and one of these holds, in a file of any type:

- a package stands below the repository root: `github.com/pyck-ai/<repo>/<package>`;
- the file is a Go file (`*.go`, `go.mod`, `go.sum`, `go.work`, `go.work.sum`) or a Go code-generation template (`*.tmpl`, `*.gotmpl`), where the repository root itself is exempt too;
- `go run`, `go get`, `go install`, `go doc`, `go list`, `go build`, `go test`, `go tool`, `go vet`, `go generate`, `module`, `require` or `=>` stands before it.

A URL to a private repository (`https://github.com/pyck-ai/<repo>/blob/...`, also `//github.com/...` and `www.github.com/...`) is never exempt, in any file: the text before `github.com` must not end in `/`, `@`, `.` or `:`. The one exception is a `*.pb.go` file, where `Z` and one byte before `github.com` is the length byte of a protobuf descriptor (it prints as `.`, `/`, `:` or `@` for a length of 46, 47, 58 or 64); a `://` earlier in the same word still makes it a URL. Outside Go files the path must also start the line or follow whitespace, a quote, a backtick, `(`, `[`, `{`, `<`, `=`, `,` or `;`. A Go file may glue it to another character, as the `go_package` option in a `*.pb.go` descriptor does (`P\x01Z8github.com/...`). A bare `pyck-ai/<repo>` (no `github.com/`) is not a Go module path and fails.

### C: issue ids

An issue number tells nothing about the repository, so `pyck-ai/<repo>#123` and `github.com/pyck-ai/<repo>/issues/123` (with or without `https://`) are no finding, in any file. The function is `isIssueReference`. Pull requests are not covered: `.../pull/123` fails, as does any other path below the repository.

## The allow file

For a reference to a private repository that the owner accepted for now, without widening the rules above, `allow-file` (`--allow-file <path>`) names it. The file may lie outside the checked tree: a mirror passes one from the source checkout. One entry per line, `<path> pyck-ai/<repo>`: the path relative to the repository root (the tree root), then the reference as the message reports it. `#` starts a comment; blank lines are ignored.

```text
# OCI image label; the public mirror still carries it. Remove when the label names the mirror.
docker-bake.hcl pyck-ai/<repo>
```

- An entry exempts that reference in that file only, on every line of it. The same reference in another file is still a finding.
- An entry that matched nothing is a finding itself (rule `allow-unused`, reported against the allow file), so a stale entry gets removed.
- Only `private-repo` findings can be allowed. A host, address or environment name (`privacy`), an internal page or a repository the check cannot look up (`repo-unknown`) cannot.
- An allow file inside the tree is read like any other file, except that its own lines are not a reference to a private repository (it names the references it allows): the privacy rules apply to it.
- Each entry should carry a comment with the reason, and each is temporary: delete it when the reference goes.

## Output

Text, one finding per line (`file:line: <check>: <message>`), then one line per check on stderr when it found something and on stdout otherwise (`public-check <check>: <n> pages, ...`).

With `--json` (input `json: "true"`) the only output is one JSON document on stdout, and the exit status is the same:

```json
{
  "path": ".",
  "public": true,
  "files": 215,
  "skipped": [{ "file": "logo.bin", "why": "binary file (a NUL byte in the first 8 KiB)" }],
  "findings": 2,
  "checks": [
    {
      "name": "public-repo",
      "findings": [{ "file": "docs/a.md", "line": 1, "rule": "page-flag", "message": "..." }]
    },
    { "name": "privacy", "findings": [] },
    { "name": "docs-files", "findings": [] }
  ]
}
```

`rule` is one of `page-flag`, `internal-marker`, `internal-link`, `private-repo`, `repo-unknown`, `allow-unused`, `privacy` and `orphan-file`. When the repository is not public the document is `{ "path": ..., "public": false, "files": 0, "findings": 0, "checks": [] }`.

## Reusing it

`scanRepository` in `public-check/public-repo.mjs` takes a directory and returns the findings without printing or exiting, so a scheduled sweep over every public repository can call it on a fresh clone, or run `node public-check/check.mjs <clone> --public-repo --repo <owner/name> --json` and read the document. The page flag and marker parsers, the allow list and the repository visibility lookup live in `docs-strip/strip.mjs`, `public-check/privacy.mjs` and `public-check/public-repo.mjs`, one copy each, shared with the other actions.
