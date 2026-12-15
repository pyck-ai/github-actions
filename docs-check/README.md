# docs-check

<!-- toc
## Contents

- [Usage](#usage)
- [Rules](#rules)
-->

Checks a docs folder: sentence-case headings, no links to the company guidelines, no github.com links to files of the repository itself, markdownlint, a `visibility` check of the `public` and `draft` front matter flags and the internal blocks that keep internal pages and text out of the public copy, a `privacy` check that keeps private hosts, addresses and environment names out of the public pages, a `public-repo` check that keeps a public repository free of internal pages, internal blocks and links to private repositories in every Markdown file, and a `source-refs` check that keeps source comments from pointing into the docs folder.

A plain JavaScript action (`node24`, no dependencies, no build step). The checker is `docs-check/check.mjs`; its header owns the local invocation. The first two checks are adapted from an earlier internal docs checker (directory mode of its heading and guideline link scripts). markdownlint runs `markdownlint-cli2@0.23.1` through the first of these that exists: `bunx` on `PATH`; the `npx` that ships with the Node running the action (started as `<that node> npx-cli.js`, so a `node` on `PATH` that is really bun does not matter); `npx` on `PATH`. A runner image with `bun` but no `npx` therefore works. If none starts, the error names what was tried. The action needs network access the first time it runs on a runner. The check imports the flag and marker rules from [docs-strip](../docs-strip/README.md) (`../docs-strip/strip.mjs`), the code that makes the public copy, so the two cannot disagree; `uses:` fetches the whole repository at the pinned commit, so the file is there.

## Usage

```yaml
- uses: actions/checkout@<sha>
- uses: pyck-ai/github-actions/docs-check@<sha>
  with:
    path: docs
    extra-words: .github/heading-words.txt # optional
    markdownlint-config: .markdownlint-cli2.yaml # optional
    docs-root: docs # optional, the `visibility`, `privacy` and `source-refs` checks
    privacy-allow: .github/privacy-allow.txt # optional
    privacy-deny: .github/privacy-deny.txt # optional
    repo-visibility: ${{ github.event.repository.visibility }} # optional, `public` switches on `public-repo`
    public-repos: some-repo,other-repo # optional, public pyck-ai repositories the API cannot be asked about
    public-skip: tests/fixtures # optional, paths `public-repo` does not read
    token: ${{ github.token }} # optional, for the GitHub API calls of `public-repo`
```

Inputs (`path`, `extra-words`, `markdownlint-config`, `docs-root`, `privacy-allow`, `privacy-deny`, `repo-visibility`, `public-repos`, `public-skip`, `token`) and their defaults are in `docs-check/action.yml`. `extra-words` is a file of proper nouns and product names that keep their capital letter in a heading, one word or phrase per line, `#` starts a comment; it adds to the list in `docs-check/heading-words.txt`. `markdownlint-config` replaces the shipped `docs-check/markdownlint-cli2.yaml` (MD013, MD041 and MD060 off) as a whole; it does not merge with it.

## Rules

The first four checks read the same files: the Markdown below `path`, skipping dot entries, symlinks and files named `AGENTS.md` or `CLAUDE.md` (agent instructions, not pages). A folder named `internal` is an ordinary folder. A `path` that is not a folder, or that holds no Markdown file, fails with exit code 2, so a wrong path cannot pass for a clean docs folder.

Every finding is one line `file:line: ...`, with `file` relative to `path`. The step fails (exit 1) when any check finds something.

| Check             | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `headings`        | headings (H1 to H6, fenced code skipped), the frontmatter `title` and the link texts of `SUMMARY.md` are in sentence case: after the first word, a word that starts with a capital letter followed by a lowercase letter is a finding. Not a finding: all-caps and CamelCase words, `code`, quoted text, the word after a colon, and the words and phrases of the allow lists (see Usage)                                                                                                                                       |
| `guideline-links` | no line links to `pyck-ai/guidelines` in any form (`github.com`, `raw.githubusercontent.com`, API, ssh, `pyck-ai.github.io/guidelines`, `~/.pyck/guidelines`); code fences are read too, because an example a reader copies is still a link. A link to another pyck-ai repository is fine                                                                                                                                                                                                                                       |
| `self-links`      | no `github.com/<owner>/<repo>/blob/...` or `.../tree/...` URL of a file or folder of the repository the docs live in; each finding names the relative link to write instead, which works when the docs are read in the repository, survives a rename, and the docs site turns into its own URL. The repository is `GITHUB_REPOSITORY` in Actions, else `--repo`, else the `origin` remote. A `tree/` URL that names no folder (a branch link) and a URL in code are no findings; a link to another repository is fine           |
| `dashes`          | no em dash (U+2014) or en dash (U+2013) in the prose of a page, front matter and link texts included; fenced and inline code is exempt. Every repository, public or private. Each finding says: restructure the sentence, do not swap in a hyphen                                                                                                                                                                                                                                                                               |
| `source-links`    | no link from a page to a source file: a relative link or a `github.com/<repo>/blob/...` URL of the repository itself whose target is not Markdown and not a picture (`.go`, `.ts`, `.mjs`, `.js`, `.sql`, `.json`, `.yml`, `.yaml`, `.sh`, `.py`, `.proto`, `.tmpl`, `Dockerfile`, `Makefile` and similar). Every repository. Each finding says: name the file as a code-font path from the repository root instead (a link to a file rots when the file moves, and in a public mirror it points at code that may not be there) |
| `markdownlint`    | `markdownlint-cli2` 0.23.1 with the shipped or the given config; each finding prints as `file:line: <rule> <description>`. A run that does not start, or a config it cannot read, fails with exit code 1 and the tool's message                                                                                                                                                                                                                                                                                                 |
| `privacy`         | no private host, address or environment name in a public page; see [The privacy check](#the-privacy-check)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `markers`         | every internal marker in every Markdown file below `docs-root` is alone on its line, balanced and not nested; see [The markers check](#the-markers-check)                                                                                                                                                                                                                                                                                                                                                                       |
| `visibility`      | the `public` and `draft` flags, the retired `access:` key and the links of public pages; see [The visibility check](#the-visibility-check)                                                                                                                                                                                                                                                                                                                                                                                      |
| `public-repo`     | in a public repository: no page without `public: true` below `docs-root`, no internal block, no link to an internal page, no URL of a private pyck-ai repository, in any Markdown file; see [The public-repo check](#the-public-repo-check)                                                                                                                                                                                                                                                                                     |
| `source-refs`     | no comment in a tracked source file points into `docs-root`; see [The source-refs check](#the-source-refs-check)                                                                                                                                                                                                                                                                                                                                                                                                                |

## The privacy check

`privacy` keeps private names out of the pages docs.pyck.cloud publishes. The repository holding this action is public, so it knows only which hosts are public and what private names look like; the names themselves stay in the repository that checks its own docs (see `privacy-deny`).

It reads the pages with `public: true` below `docs-root` (`AGENTS.md` and `CLAUDE.md` skipped), their internal blocks left out: the text that the public copy keeps. Every other line is read: prose, code blocks, link targets and front matter. There is no inline escape; a public host goes on the allow list.

- **Hosts.** Any host name under `pyck.cloud`, `pyck.dev`, `pyck.ai` or `pyck.io`, at any depth of sub-domain, in any case, also inside a URL, fails unless it is on the allow list. Built in: `docs.pyck.cloud`, `eu.pyck.cloud`, `ips.pyck.cloud`, `barcodes.pyck.cloud`, `demo.pyck.cloud`, `_pyck.pyck.cloud` and `debug.pyck.cloud` (`docs.pyck.cloud` is our public docs site, also when a badge URL writes it as `https%3A%2F%2Fdocs.pyck.cloud`: a percent-escape is not part of a host name). Also built in: the error domains of our services (see `google.rpc.ErrorInfo`), `api.pyck.ai` and exactly one label of `[a-z0-9-]+` in front of it, such as `stock.api.pyck.ai`; `a.b.api.pyck.ai` fails. A sub-domain such as `dev.`, `test.`, `staging.` or `nonprod.` in front of one of our domains names an environment; it is covered by this rule and the message says so. The bare domain (`pyck.cloud`, `pyck.dev`, `pyck.ai`, `pyck.io`) is the company name and always passes. A name ending in `.localhost` always passes.
- **Addresses.** An email address at one of those domains fails unless it is on the allow list. Built in: `support@pyck.io` and `hello@pyck.ai`. Its host part is not reported a second time.
- **Environment and cluster names.** These patterns reveal only the scheme of the names, so they live here: `pyck-` followed by `dev`, `test`, `prod`, `demo`, `nonprod` or `staging` as a name (a suffix such as `pyck-prod-sample` counts), any name that contains `nonprod`, and any lowercase name that starts with `eu-` (cloud region codes such as `eu-west-1` or `eu-central-1` pass). Plain words such as "staging", "test", "dev" or "production" are no finding: logistics pages say "staging area".
- **`privacy-allow`.** A file of extra public hosts, addresses and names, one per line, `#` starts a comment. A line with `@` is an address, a line with `.` a host, any other line a name: it exempts a match of the environment and cluster name patterns that equals it (case-insensitive), such as a local secret key named `pyck-test-<something>`. Entries are exact: an allowed `x.pyck.cloud` does not allow `y.x.pyck.cloud`, and an allowed name does not allow a longer one. A name does not exempt a `privacy-deny` match. They add to the built-in lists.
- **`privacy-deny`.** A file of extra private words, one per line: a word, or a regular expression between slashes (`/gizmo-\d+/`). An entry matches as a whole word (not inside a longer word or a hyphenated name), case-insensitive. Keep the file where the private names may live; do not put it in a public repository that names them. Without it only the patterns above apply.

The summary line is `docs-check privacy: <pages> pages, no finding`. A finding is `file:line: privacy: <match> (<why> <fix>)`, with `file` relative to `docs-root`. The why names the rule that matched (host not on the allow list, environment name pattern, repo deny list); the fix is to write a placeholder (`example.com`, `<env>`), to move the detail to a page without `public: true` or into an internal block, or to add a public host to `privacy-allow`. A missing `docs-root` prints `docs-check privacy: no docs folder, nothing checked` and passes; a `privacy-allow` or `privacy-deny` that is no file, or a deny regex that does not compile, ends with exit code 2.

## The markers check

`markers` fails a pull request on a malformed internal marker, so the mistake does not wait for [docs-strip](../docs-strip/README.md) to stop on it when the public copy is made. It reads every Markdown file below `docs-root` with the stripper's own parser (`internalBlocks` in `docs-strip/strip.mjs`), so the two cannot disagree: dot folders, `AGENTS.md` and `CLAUDE.md` are read too, because the stripper reads them. Symlinks, `.git` and `node_modules` are skipped. It runs in every repository, public or private, and also when `docs-root` has pages that are not public.

Each marker (an HTML comment, text in [docs-strip](../docs-strip/README.md#rules)) is alone on its line (surrounding whitespace is allowed), outside a fenced code block, balanced and not nested. Markers inside a code fence are text. A finding is `file:line: markers: ...`, with `file` relative to the working directory.

| Finding                                                                                | Meaning                                                  |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `a.md:9: markers: ... inside the block opened on line 7 (blocks are not nested)`       | a nested opening marker                                  |
| `a.md:12: markers: ... with no ... before it`                                          | a closing marker with no opening one                     |
| `a.md:17: markers: ... is never closed by ...`                                         | an opening marker with no closing one (line of the open) |
| `a.md:15: markers: ... (an internal marker is alone on its line, outside fenced code)` | a marker with other text on its line                     |

## The visibility check

`visibility` keeps the pages and text that docs.pyck.cloud and the public mirror must not show out of the public copy. The docs are internal by default: a page is public only when its front matter says `public: true`, and parts of a public page stay internal between two marker lines. The check reads every Markdown file below `docs-root` (default `docs`); a folder named `internal` is an ordinary folder and decides nothing (dot entries, symlinks and files named `AGENTS.md` or `CLAUDE.md` are skipped). [docs-strip](../docs-strip/README.md) makes the public copy with the same rules.

| Front matter                  | Internal site         | Public site | Public mirror |
| ----------------------------- | --------------------- | ----------- | ------------- |
| `public: true`                | shown                 | shown       | kept          |
| `public: true`, `draft: true` | shown, Draft label    | removed     | kept          |
| no `public`                   | shown, Internal label | removed     | removed       |
| no `public`, `draft: true`    | shown, both labels    | removed     | removed       |

- **Flags.** `public` and `draft` are one top-level front matter line each, written exactly `public: true` or `public: false` (`draft: true`, `draft: false`): lowercase, no quotes, at most once. Any other form (`Public: yes`, `public: "true"`, a repeated key) is a finding.
- **Retired key.** An `access:` line is a finding: use `public: true` or remove the line.
- **Internal blocks.** The markers are the [`markers` check](#the-markers-check), not this one. A block in a page that is not public is allowed and does nothing.
- **Links.** A page with `public: true` must not have a relative Markdown link to a page without `public: true` or with `draft: true`, unless the link sits inside an internal block. Absolute URLs, anchor-only links, links in code and links to a path that is no Markdown file are skipped; `#anchor` and `?query` are dropped before the link is resolved. An internal page may link to any page.
- When `docs-root` does not exist, the check prints `docs-check visibility: no docs folder, nothing checked` and passes.

The summary line is `docs-check visibility: <pages> pages, <public> public, <internal> internal, <draft> draft, no finding`. A finding is `file:line: visibility: ...`, with `file` relative to `docs-root`.

| Finding                                                                                                                                    | Meaning                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| `a.md:2: visibility: Public: true (wrong form: write exactly "public: true" or "public: false", lowercase, no quotes)`                     | a capital letter, quotes or another value        |
| `a.md:4: visibility: public: key twice, public: true (first on line 2; write it once)`                                                     | a flag a second time                             |
| ``a.md:2: visibility: access: public (retired: use `public: true` or remove the line)``                                                    | the retired key                                  |
| `a.md:12: visibility: link to b.md, an internal page (not in the public copy; write plain text, or put the link inside an internal block)` | a public page links to a page that is not public |
| `a.md:12: visibility: link to b.md, a draft page (not in the public copy; ...)`                                                            | a public page links to a draft page              |

## The public-repo check

A public repository must hold no internal information and no reference to internal resources, in any Markdown file: a README or an `AGENTS.md` is as public as a docs page. The `visibility` check protects the public copy of the docs; `public-repo` protects the repository itself.

The check is on when the repository is public, and off otherwise:

| Way to say it                                                                         | Effect                                                                                                                                    |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--public-repo` (CLI)                                                                 | on                                                                                                                                        |
| input `repo-visibility` (action; CLI: the `INPUT_REPO-VISIBILITY` variable): `public` | on; any other value is off. Pass `${{ github.event.repository.visibility }}`                                                              |
| neither, with `GITHUB_EVENT_PATH` set                                                 | on when the event payload says `visibility: public` or `private: false`; so a workflow needs no input, and a run outside Actions is off   |
| `--only public-repo` (CLI)                                                            | runs only this check (and the privacy check) on every Markdown file below the working directory. `docs-strip --check-public-repo` uses it |

It reads every `*.md` that `git ls-files` lists in the working directory (every `*.md` below it when it is no git work tree), minus the paths of `--public-skip` (input `public-skip`, comma separated prefixes). What it reports, as `file:line: public-repo: ...` with `file` relative to the working directory:

- **Pages below `docs-root`.** Every page says `public: true` and is no draft. A page with `public: false`, no `public` key or `draft: true` is a finding, whatever folder it sits in.
- **Other files.** A `README.md`, `AGENTS.md` or any Markdown file outside `docs-root` has no front matter to ask for. It is a finding only when it says `public: false` or `draft: true`, or has a malformed flag or marker.
- **Internal blocks.** Any marker of an internal block, in any file, is a finding. The stripper removes the blocks before a copy is published, so a repository that still holds one is not ready to be public. Markers inside a code fence are text.
- **Links to internal pages.** A relative link from any file to a Markdown file that is a finding by the two rules above is a finding. A link inside an internal block is no cover here: the block is itself a finding.
- **Links to private repositories.** A URL of a pyck-ai repository (`github.com/pyck-ai/<repo>` over https or ssh, `raw.githubusercontent.com/pyck-ai/<repo>`, `api.github.com/repos/pyck-ai/<repo>`; code fences included) is a finding unless the repository is public. This repository itself (`GITHUB_REPOSITORY` or `--repo`) and the names in `--public-repos a,b,c` (input `public-repos`, `name` or `pyck-ai/name`) count as public without asking. Every other repository is asked once of `https://api.github.com/repos/pyck-ai/<repo>`, with `token` (else `GITHUB_TOKEN`, `GH_TOKEN`) and without it when the token is refused with 401. The answer `private: false` is public; `private: true` and 404 (private or absent) are not public. **Any other result, or no answer, is a finding that names `--public-repos`**: the check denies when it is unsure and never retries. Offline, list the known public repositories with `--public-repos`.
- **Privacy in every file.** The [privacy check](#the-privacy-check) reads every Markdown file the check reads, not only the pages with `public: true`: a private host, address or environment name in a README is a leak too. Its allow and deny files apply as usual.

The summary lines are `docs-check public-repo: <n> files, no internal page, internal block or private repository named` and `docs-check privacy: <n> files of a public repository, no finding`. A finding below `docs-root` that `visibility` reports as well (a malformed flag) is reported by `visibility` only, unless `--only` is given.

The check is destructive of nothing; it only reads. A mirror that publishes a stripped copy of a private repository runs it on that copy after the strip: see [docs-strip](../docs-strip/README.md#publishing-to-a-public-mirror).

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
