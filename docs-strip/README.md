# docs-strip

<!-- toc
## Contents

- [Usage](#usage)
- [Publishing to a public mirror](#publishing-to-a-public-mirror)
- [What it does](#what-it-does)
- [Rules](#rules)
-->

Makes the public copy of a docs tree, in place. The docs are written once, as the internal documentation; a page is public only when it says `public: true`, and parts of a public page can stay internal. This action removes everything else, so the public docs site and the public mirror of a repository run the same code and get the same result. [docs-check](../docs-check/README.md) reads the same flags and markers (it imports `strip.mjs`) and fails a pull request before the strip would.

A plain JavaScript action (`node24`, no dependencies, no build step). The script is `docs-strip/strip.mjs`; its header owns the local invocation.

## Usage

Run it on a checkout, or on a copy of one, before publishing the copy:

```yaml
- uses: actions/checkout@<sha>
- uses: pyck-ai/github-actions/docs-strip@<sha>
  with:
    path: . # optional
    docs-root: docs # optional
    check-public-repo: "true" # optional, for a tree that a public mirror publishes
    public-repos: some-repo,other-repo # optional, with check-public-repo
```

Locally:

```sh
node docs-strip/strip.mjs <dir> [--docs-root docs] [--check-public-repo [--public-repos a,b,c]]
```

| Input               | CLI                   | Default | Meaning                                                                                                                                                                                    |
| ------------------- | --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `path`              | first argument        | `.`     | Folder to strip, relative to the workspace: the root of the checkout.                                                                                                                      |
| `docs-root`         | `--docs-root`         | `docs`  | Docs folder below `path` that is stripped; files outside it are not touched. It must be a folder below `path`, not `path` itself.                                                          |
| `check-public-repo` | `--check-public-repo` | `false` | After the strip, run [docs-check's public-repo check](../docs-check/README.md#the-public-repo-check) on the result and fail the step when it finds something. See the next section.        |
| `public-repos`      | `--public-repos`      | empty   | Comma separated pyck-ai repositories known to be public, for `check-public-repo` when the GitHub API is not reachable. The API call uses `GITHUB_TOKEN` of the environment when it is set. |

The strip is destructive on purpose: use it on the copy that is published (the mirror's working tree, the docs site's collected pages), never on the checkout the team works in.

Exit codes: 0 done, 1 a malformed flag or marker (nothing was changed) or, with `check-public-repo`, a finding of that check (the tree is stripped already), 2 a bad path or option.

## Publishing to a public mirror

A public mirror (pyck to pyck-oss) publishes the stripped tree, so the mirror workflow runs the strip on its working copy and then the `public-repo` check of [docs-check](../docs-check/README.md#the-public-repo-check) on the result. The strip only touches `docs-root`; the check reads every Markdown file of the tree, so it also catches what the strip does not remove: a README or an `AGENTS.md` outside `docs-root` that holds an internal marker, says `public: false`, links to an internal page or names a private pyck-ai repository or host. Fix those in the source repository.

```yaml
- uses: pyck-ai/github-actions/docs-strip@<sha>
  with:
    path: mirror-tree # the working copy that is pushed to the public repository
    check-public-repo: "true"
  env:
    GITHUB_TOKEN: ${{ github.token }} # read access to repository metadata; a repository the token cannot see counts as private
```

`check-public-repo` is the same as a second step that runs `node docs-check/check.mjs --only public-repo` with the working copy as the current folder. The checked tree is not the repository the job runs in, so the check does not treat `GITHUB_REPOSITORY` as public: every pyck-ai repository named in a file is asked of the GitHub API, and the check fails closed when it cannot tell (pass `public-repos` to name the known public ones, for example the mirror's own name).

## What it does

Below `docs-root` (dot folders and symlinks included, so nothing stays hidden):

1. Deletes every `*.md` that has no `public: true` front matter line, or has `draft: true`. A symlink named `*.md` is deleted, never followed.
2. Removes the internal blocks, marker lines included, from the pages that stay.
3. Deletes every file that is not Markdown (a picture, a `Taskfile.yaml`, any other file) unless a page that stays links to it with a relative link or image. The links are read from the page after step 2, so a picture that only an internal block shows is deleted, and so is one that only a removed page, a code fence or inline code mentions. A symlink is deleted, never followed. A link that leaves `docs-root` keeps nothing: files outside it are not touched.
4. Deletes the folders left empty, bottom-up. `docs-root` itself stays. A folder that still holds a linked file stays.

It reads every page first and changes nothing when it finds an error. Every error is one line `file:line: message`, with `file` relative to `path`, followed by a summary line. On success it prints `docs-strip: <kept> pages kept (<n> with internal blocks removed), <deleted> deleted, <n> empty folders removed in <docs-root>`.

## Rules

- **Front matter flags.** `public: true` and `draft: true` (and `: false`) are one top-level line each in the front matter, written exactly so: lowercase, no quotes, at most once. `Public: yes`, `public: "true"` and a repeated key are errors. A page without `public` is internal. `draft: true` is independent of `public`; a page with both is removed here (the public site hides it until `draft` goes, see the visibility table in the docs-check README).
- **Retired key.** An `access:` line is an error: use `public: true` or remove the line.
- **Internal blocks.**

  ```markdown
  Text everyone may read.

  <!-- internal -->

  Text only for the team.
  <!-- /internal -->
  ```

  Each marker is alone on its line (surrounding whitespace is allowed) and outside a fenced code block; markers inside a fence are text. Markers are balanced and not nested: an unclosed, unopened, nested or not-alone marker is an error. A block in a page that is not public is allowed and does nothing.

- **The folder decides nothing.** A folder named `internal` is an ordinary folder; a page in it with `public: true` is kept.

The functions `pageFlags`, `internalBlocks`, `removeInternalBlocks`, `isPublished`, `pageFiles`, `strip` and `main` are exported for import.
