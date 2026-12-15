# docs-strip

<!-- toc
## Contents

- [Usage](#usage)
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
```

Locally:

```sh
node docs-strip/strip.mjs <dir> [--docs-root docs]
```

| Input       | Default | Meaning                                                                                                                                            |
| ----------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`      | `.`     | Folder to strip, relative to the workspace: the root of the checkout. The CLI takes it as its first argument.                                      |
| `docs-root` | `docs`  | Docs folder below `path` whose Markdown files are stripped; files outside it are not touched. It must be a folder below `path`, not `path` itself. |

The strip is destructive on purpose: use it on the copy that is published (the mirror's working tree, the docs site's collected pages), never on the checkout the team works in.

Exit codes: 0 done, 1 a malformed flag or marker (nothing was changed), 2 a bad path or option.

## What it does

Below `docs-root` (dot folders and symlinks included, so nothing stays hidden):

1. Deletes every `*.md` that has no `public: true` front matter line, or has `draft: true`. A symlink named `*.md` is deleted, never followed.
2. Removes the internal blocks, marker lines included, from the pages that stay.
3. Deletes the folders left empty, bottom-up. `docs-root` itself stays. Files that are not Markdown (images) are not touched, so a folder that still holds one stays.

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
