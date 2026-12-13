# docs-check

<!-- toc
## Contents

- [Usage](#usage)
- [Rules](#rules)
-->

Checks a docs folder: sentence-case headings, no links to the company guidelines, no github.com links to files of the repository itself, markdownlint, and an `access` front matter key that keeps internal pages apart from the public ones.

A plain JavaScript action (`node24`, no dependencies, no build step). The checker is [`check.mjs`](./check.mjs); its header owns the local invocation. The first two checks are adapted from [pyck-ai/docs-poc](https://github.com/pyck-ai/docs-poc) at `9ec8c73` (directory mode of `check-headings.mjs` and `check-guideline-links.mjs`). markdownlint runs `markdownlint-cli2@0.23.1` through the first of these that exists: `bunx` on `PATH`; the `npx` that ships with the Node running the action (started as `<that node> npx-cli.js`, so a `node` on `PATH` that is really bun does not matter); `npx` on `PATH`. A runner image with `bun` but no `npx` therefore works. If none starts, the error names what was tried. The action needs network access the first time it runs on a runner.

## Usage

```yaml
- uses: actions/checkout@<sha>
- uses: pyck-ai/github-actions/docs-check@<sha>
  with:
    path: docs
    extra-words: .github/heading-words.txt # optional
    markdownlint-config: .markdownlint-cli2.yaml # optional
    docs-root: docs # optional, the `access` check only
```

Inputs (`path`, `extra-words`, `markdownlint-config`, `docs-root`) and their defaults are in [`action.yml`](./action.yml). `extra-words` is a file of proper nouns and product names that keep their capital letter in a heading, one word or phrase per line, `#` starts a comment; it adds to the list in [`heading-words.txt`](./heading-words.txt). `markdownlint-config` replaces the shipped [`markdownlint-cli2.yaml`](./markdownlint-cli2.yaml) (MD013, MD041 and MD060 off) as a whole; it does not merge with it.

## Rules

The first four checks read the same files: the Markdown below `path`, skipping dot entries, symlinks, folders named `internal` and files named `AGENTS.md` or `CLAUDE.md` (agent instructions, not pages). A `path` that is not a folder, or that holds no Markdown file, fails with exit code 2, so a wrong path cannot pass for a clean docs folder.

Every finding is one line `file:line: ...`, with `file` relative to `path`. The step fails (exit 1) when any check finds something.

| Check             | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `headings`        | headings (H1 to H6, fenced code skipped), the frontmatter `title` and the link texts of `SUMMARY.md` are in sentence case: after the first word, a word that starts with a capital letter followed by a lowercase letter is a finding. Not a finding: all-caps and CamelCase words, `code`, quoted text, the word after a colon, and the words and phrases of the allow lists (see Usage)                                                                                                                             |
| `guideline-links` | no line links to `pyck-ai/guidelines` in any form (`github.com`, `raw.githubusercontent.com`, API, ssh, `pyck-ai.github.io/guidelines`, `~/.pyck/guidelines`); code fences are read too, because an example a reader copies is still a link. A link to another pyck-ai repository is fine                                                                                                                                                                                                                             |
| `self-links`      | no `github.com/<owner>/<repo>/blob/...` or `.../tree/...` URL of a file or folder of the repository the docs live in; each finding names the relative link to write instead, which works when the docs are read in the repository, survives a rename, and the docs site turns into its own URL. The repository is `GITHUB_REPOSITORY` in Actions, else `--repo`, else the `origin` remote. A `tree/` URL that names no folder (a branch link) and a URL in code are no findings; a link to another repository is fine |
| `markdownlint`    | `markdownlint-cli2` 0.23.1 with the shipped or the given config; each finding prints as `file:line: <rule> <description>`. A run that does not start, or a config it cannot read, fails with exit code 1 and the tool's message                                                                                                                                                                                                                                                                                       |
| `access`          | every page below `docs-root` says whether it is published, in its front matter; see [The access check](#the-access-check)                                                                                                                                                                                                                                                                                                                                                                                             |

## The access check

`access` keeps the pages that docs.pyck.cloud publishes apart from the internal ones. Docs are public by default: everything below `docs-root` (default `docs`) is published except the pages below a folder named `internal`, at any depth. Unlike the other four, the check reads every Markdown file below `docs-root`, folders named `internal` included (dot entries, symlinks and files named `AGENTS.md` or `CLAUDE.md` are still skipped).

Every page below `docs-root` has the key as one top-level front matter line, written exactly `access: public` or `access: internal`: lowercase, no quotes, once. A file named `SUMMARY.md` is exempt. A file with no front matter counts as missing the key.

- A page below a folder named `internal` (for example `docs/internal/a.md` or `docs/x/internal/a.md`) must say `access: internal`.
- Every other page must say `access: public`.
- A relative Markdown link in a public page must not name an internal page. Absolute URLs, anchor-only links, links in code and links to a path that is no file are skipped; `#anchor` and `?query` are dropped before the link is resolved. An internal page may link to a public one.
- When `docs-root` does not exist, the check prints `docs-check access: no docs folder, nothing checked` and passes.

The summary line is `docs-check access: <pages> pages, <public> public, <internal> internal, no finding`. A finding is `file:line: access: ...` (the wrong-form finding has the offending line there instead), with `file` relative to `docs-root`.

| Finding                                                                                                                                           | Meaning                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `a.md:1: access: missing (write "access: public" in the front matter)`                                                                            | no key; the message says "internal" for a page below an `internal/` folder           |
| `a.md:2: Access: public (wrong form: write exactly "access: public", lowercase, no quotes)`                                                       | a capital letter, quotes or another value; the text before `(wrong form` is the line |
| `a.md:4: access: key twice, access: public (first on line 2; write it once)`                                                                      | the key a second time                                                                |
| `a.md:3: access: internal outside an internal/ folder, so it is published (move the page into an internal/ folder, or write "access: public")`    | an internal label on a page that would be published                                  |
| `internal/a.md:2: access: public below an internal/ folder, so it is not published (move the page out of internal/, or write "access: internal")` | a public label on a page that is not published                                       |
| `a.md:12: access: link to internal/x.md, an internal page (not published; write plain text instead)`                                              | a public page links to an internal page                                              |
