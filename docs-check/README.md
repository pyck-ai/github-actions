# docs-check

<!-- toc
## Contents

- [Usage](#usage)
- [Rules](#rules)
-->

Checks a docs folder: sentence-case headings, no links to the company guidelines, no github.com links to files of the repository itself, markdownlint, an `access` front matter key that keeps internal pages apart from the public ones, a `privacy` check that keeps private hosts, addresses and environment names out of the public pages, and a `source-refs` check that keeps source comments from pointing into the docs folder.

A plain JavaScript action (`node24`, no dependencies, no build step). The checker is `docs-check/check.mjs`; its header owns the local invocation. The first two checks are adapted from [pyck-ai/docs-poc](https://github.com/pyck-ai/docs-poc) at `9ec8c73` (directory mode of `check-headings.mjs` and `check-guideline-links.mjs`). markdownlint runs `markdownlint-cli2@0.23.1` through the first of these that exists: `bunx` on `PATH`; the `npx` that ships with the Node running the action (started as `<that node> npx-cli.js`, so a `node` on `PATH` that is really bun does not matter); `npx` on `PATH`. A runner image with `bun` but no `npx` therefore works. If none starts, the error names what was tried. The action needs network access the first time it runs on a runner.

## Usage

```yaml
- uses: actions/checkout@<sha>
- uses: pyck-ai/github-actions/docs-check@<sha>
  with:
    path: docs
    extra-words: .github/heading-words.txt # optional
    markdownlint-config: .markdownlint-cli2.yaml # optional
    docs-root: docs # optional, the `access`, `privacy` and `source-refs` checks
    privacy-allow: .github/privacy-allow.txt # optional
    privacy-deny: .github/privacy-deny.txt # optional
```

Inputs (`path`, `extra-words`, `markdownlint-config`, `docs-root`, `privacy-allow`, `privacy-deny`) and their defaults are in `docs-check/action.yml`. `extra-words` is a file of proper nouns and product names that keep their capital letter in a heading, one word or phrase per line, `#` starts a comment; it adds to the list in `docs-check/heading-words.txt`. `markdownlint-config` replaces the shipped `docs-check/markdownlint-cli2.yaml` (MD013, MD041 and MD060 off) as a whole; it does not merge with it.

## Rules

The first four checks read the same files: the Markdown below `path`, skipping dot entries, symlinks, folders named `internal` and files named `AGENTS.md` or `CLAUDE.md` (agent instructions, not pages). A `path` that is not a folder, or that holds no Markdown file, fails with exit code 2, so a wrong path cannot pass for a clean docs folder.

Every finding is one line `file:line: ...`, with `file` relative to `path`. The step fails (exit 1) when any check finds something.

| Check             | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `headings`        | headings (H1 to H6, fenced code skipped), the frontmatter `title` and the link texts of `SUMMARY.md` are in sentence case: after the first word, a word that starts with a capital letter followed by a lowercase letter is a finding. Not a finding: all-caps and CamelCase words, `code`, quoted text, the word after a colon, and the words and phrases of the allow lists (see Usage)                                                                                                                             |
| `guideline-links` | no line links to `pyck-ai/guidelines` in any form (`github.com`, `raw.githubusercontent.com`, API, ssh, `pyck-ai.github.io/guidelines`, `~/.pyck/guidelines`); code fences are read too, because an example a reader copies is still a link. A link to another pyck-ai repository is fine                                                                                                                                                                                                                             |
| `self-links`      | no `github.com/<owner>/<repo>/blob/...` or `.../tree/...` URL of a file or folder of the repository the docs live in; each finding names the relative link to write instead, which works when the docs are read in the repository, survives a rename, and the docs site turns into its own URL. The repository is `GITHUB_REPOSITORY` in Actions, else `--repo`, else the `origin` remote. A `tree/` URL that names no folder (a branch link) and a URL in code are no findings; a link to another repository is fine |
| `markdownlint`    | `markdownlint-cli2` 0.23.1 with the shipped or the given config; each finding prints as `file:line: <rule> <description>`. A run that does not start, or a config it cannot read, fails with exit code 1 and the tool's message                                                                                                                                                                                                                                                                                       |
| `privacy`         | no private host, address or environment name in a public page; see [The privacy check](#the-privacy-check)                                                                                                                                                                                                                                                                                                                                                                                                            |
| `access`          | every page below `docs-root` says whether it is published, in its front matter; see [The access check](#the-access-check)                                                                                                                                                                                                                                                                                                                                                                                             |
| `source-refs`     | no comment in a tracked source file points into `docs-root`; see [The source-refs check](#the-source-refs-check)                                                                                                                                                                                                                                                                                                                                                                                                      |

## The privacy check

`privacy` keeps private names out of the pages docs.pyck.cloud publishes. The repository holding this action is public, so it knows only which hosts are public and what private names look like; the names themselves stay in the repository that checks its own docs (see `privacy-deny`).

It reads the same pages as the first four checks: the Markdown below `docs-root` that the `access` check treats as public (not below a folder named `internal`; `AGENTS.md` and `CLAUDE.md` skipped). Every line is read: prose, code blocks, link targets and front matter. There is no inline escape; a public host goes on the allow list.

- **Hosts.** Any host name under `pyck.cloud`, `pyck.dev`, `pyck.ai` or `pyck.io`, at any depth of sub-domain, in any case, also inside a URL, fails unless it is on the allow list. Built in: `docs.pyck.cloud`, `eu.pyck.cloud`, `ips.pyck.cloud`, `barcodes.pyck.cloud`, `demo.pyck.cloud`, `_pyck.pyck.cloud` and `debug.pyck.cloud`. Also built in: the error domains of our services (see `google.rpc.ErrorInfo`), `api.pyck.ai` and exactly one label of `[a-z0-9-]+` in front of it, such as `stock.api.pyck.ai`; `a.b.api.pyck.ai` fails. A sub-domain such as `dev.`, `test.`, `staging.` or `nonprod.` in front of one of our domains names an environment; it is covered by this rule and the message says so. The bare domain (`pyck.cloud`, `pyck.dev`, `pyck.ai`, `pyck.io`) is the company name and always passes. A name ending in `.localhost` always passes.
- **Addresses.** An email address at one of those domains fails unless it is on the allow list. Built in: `support@pyck.io` and `hello@pyck.ai`. Its host part is not reported a second time.
- **Environment and cluster names.** These patterns reveal only the scheme of the names, so they live here: `pyck-` followed by `dev`, `test`, `prod`, `demo`, `nonprod` or `staging` as a name (a suffix such as `pyck-prod-sample` counts), any name that contains `nonprod`, and any lowercase name that starts with `eu-` (cloud region codes such as `eu-west-1` or `eu-central-1` pass). Plain words such as "staging", "test", "dev" or "production" are no finding: logistics pages say "staging area".
- **`privacy-allow`.** A file of extra public hosts, addresses and names, one per line, `#` starts a comment. A line with `@` is an address, a line with `.` a host, any other line a name: it exempts a match of the environment and cluster name patterns that equals it (case-insensitive), such as a local secret key named `pyck-test-<something>`. Entries are exact: an allowed `x.pyck.cloud` does not allow `y.x.pyck.cloud`, and an allowed name does not allow a longer one. A name does not exempt a `privacy-deny` match. They add to the built-in lists.
- **`privacy-deny`.** A file of extra private words, one per line: a word, or a regular expression between slashes (`/gizmo-\d+/`). An entry matches as a whole word (not inside a longer word or a hyphenated name), case-insensitive. Keep the file where the private names may live; do not put it in a public repository that names them. Without it only the patterns above apply.

The summary line is `docs-check privacy: <pages> pages, no finding`. A finding is `file:line: privacy: <match> (<why> <fix>)`, with `file` relative to `docs-root`. The why names the rule that matched (host not on the allow list, environment name pattern, repo deny list); the fix is to write a placeholder (`example.com`, `<env>`), to move the detail to a page below `internal/`, or to add a public host to `privacy-allow`. A missing `docs-root` prints `docs-check privacy: no docs folder, nothing checked` and passes; a `privacy-allow` or `privacy-deny` that is no file, or a deny regex that does not compile, ends with exit code 2.

## The access check

`access` keeps the pages that docs.pyck.cloud publishes apart from the internal ones. Docs are public by default: everything below `docs-root` (default `docs`) is published except the pages below a folder named `internal`, at any depth. Unlike the first four, the check reads every Markdown file below `docs-root`, folders named `internal` included (dot entries, symlinks and files named `AGENTS.md` or `CLAUDE.md` are still skipped).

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

## The source-refs check

`source-refs` keeps source code from pointing into the docs folder: a comment such as `// see docs/developers/x.md` goes stale when the page moves. Say it in the comment itself, or let the page name the source file as a code-font path from the repository root.

It reads every file `git ls-files` lists in the repository (run from the repository root), except Markdown (`*.md`, `*.mdx`), files below `docs-root`, binary files (a NUL byte in the first 8 KB) and files whose type has no known comment syntax. Only comment text is read: string literals, `CODEOWNERS` entries, CI path filters and the like are not checked.

| Comment syntax   | Files                                                                                                                                                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `//` and `/* */` | `go`, `gobra`, `js`, `mjs`, `cjs`, `ts`, `tsx`, `jsx`, `java`, `kt`, `swift`, `rs`, `c`, `h`, `cc`, `cpp`, `proto`                                                                                                                                                          |
| `#`              | `graphql`, `gql`, `sh`, `bash`, `zsh`, `py`, `rb`, `yaml`, `yml`, `toml`, `tf`, `hcl`, `mk`, `env`, `Dockerfile`, `Containerfile`, `Makefile`, `.env` and `.env.*`, `.envrc`, `.editorconfig`, `.gitattributes` and every `*ignore` dotfile (`.gitignore`, `.publicignore`) |
| `--` and `/* */` | `sql`                                                                                                                                                                                                                                                                       |

A finding is a path that starts with `<docs-root>/` and is not preceded by a letter, digit, `_`, `.`, `-` or `/`, so `https://a.com/docs/b`, `my-docs/b.md` and `~/.pyck/guidelines/docs/git.md` are no findings. It needs at least one more path segment after the slash (`docs/developers/x.md`, `docs/internal/`, `docs/reference`). A bare `docs/` and a glob whose first segment is only a wildcard (`docs/*.md`, `docs/**`) name the folder, not a page, and are no findings; `docs/workflow*.md` is one. It is reported as `file:line: comment points at docs/... (...)`, with `file` relative to the repository root. A trailing `.`, `,`, `;`, `:`, `!` or `?` is not part of the path. When `docs-root` does not exist, the check prints `docs-check source-refs: no docs folder, nothing checked` and passes; in a folder that is no git work tree it prints `docs-check source-refs: not a git work tree, nothing checked` and passes.

Strings are skipped before a comment marker is looked for, so `"**/*.md"` opens no block comment and `"# docs/a.md"` is no finding: `"..."` and `'...'` with backslash escapes on one line for every syntax, and for the `//` family `` `...` `` strings that may span lines (raw in Go and gobra, with backslash escapes in js, mjs, cjs, ts, tsx and jsx).

Known limitations: the detection is simple, not a parser. A quote with no closing quote on its line is an ordinary character (`don't`, a Rust lifetime), so a string that spans lines is not followed except the backtick ones above (Python triple quotes, YAML block scalars, shell heredocs, Java text blocks, Rust raw strings and `$'...'` quoting are not understood, and a `#` inside them counts as a comment). Nested block comments are not understood.
