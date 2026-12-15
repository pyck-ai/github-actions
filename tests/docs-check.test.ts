import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintCommand, main } from "../docs-check/check.mjs";

// Runs docs-check's main() in-process against the fixture trees in
// tests/fixtures/docs-check/<case>/ (each holds a `docs/` folder). The first
// two checks need no tools, so most tests inject a `lint` that finds nothing.
// The "markdownlint" block starts the real script, which runs the pinned
// markdownlint-cli2 through bunx or npx and so needs network access the first time.

const root = join(__dirname, "..");
const script = join(root, "docs-check", "check.mjs");
const fixtures = join(__dirname, "fixtures", "docs-check");
const tmpBase = join(tmpdir(), "docs-check-tests");

type Lint = (args: { dir: string; files: string[]; config: string }) => string[];
interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function copyTree(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) copyTree(join(src, e.name), join(dest, e.name));
    // AGENTS.md fixtures are stored as AGENTS.md.fixture, so no agent loads them as instructions.
    else copyFileSync(join(src, e.name), join(dest, e.name.replace(/\.fixture$/, "")));
  }
}

/** Copies a fixture to a fresh temp dir (the workspace), runs fn on it and removes it. */
async function withFixture<T>(fixture: string, fn: (ws: string) => T | Promise<T>): Promise<T> {
  mkdirSync(tmpBase, { recursive: true });
  const ws = mkdtempSync(join(tmpBase, "ws-"));
  try {
    copyTree(join(fixtures, fixture), ws);
    return await fn(ws);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const noLint: Lint = () => [];

/** Points the access check at a folder that does not exist, unless the arguments name `--docs-root`. */
const withoutAccess = (argv: string[]) =>
  argv.includes("--docs-root") ? argv : [...argv, "--docs-root", "no-docs-root"];

async function runMain(
  argv: string[],
  cwd: string,
  env: Record<string, string> = {},
  lint: Lint = noLint,
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const status = await main({
    argv: withoutAccess(argv),
    // The repository the self-links check compares against; a fixture is not a git checkout.
    // The older fixtures carry no `access` key, so the access check looks at a folder that is not there.
    env: {
      GITHUB_ACTIONS: "",
      GITHUB_REPOSITORY: "pyck-ai/example",
      "INPUT_DOCS-ROOT": "no-docs-root",
      ...env,
    },
    cwd,
    lint,
    log: (l: string) => out.push(`${l}\n`),
    error: (l: string) => err.push(`${l}\n`),
  });
  return { status, stdout: out.join(""), stderr: err.join("") };
}

/** Starts the real script, with the real markdownlint-cli2. */
function spawnScript(args: string[], cwd: string): RunResult {
  const res = spawnSync("node", [script, ...withoutAccess(args)], {
    cwd,
    encoding: "utf8",
    // No event payload: the one of a public repository's CI run would switch the public-repo check on.
    env: {
      ...process.env,
      GITHUB_ACTIONS: "",
      GITHUB_EVENT_PATH: "",
      GITHUB_REPOSITORY: "pyck-ai/example",
    },
    timeout: 120_000,
  });
  return { status: res.status as number, stdout: res.stdout, stderr: res.stderr };
}

describe("docs-check", () => {
  describe("headings", () => {
    it("passes on sentence-case headings, titles and SUMMARY.md labels", async () => {
      await withFixture("pass", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain("docs-check headings: all 6 headings, titles and labels");
        expect(res.status).toBe(0);
      });
    });

    it("fails on a title and a heading, naming file and line relative to path", async () => {
      await withFixture("headings-fail", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain("page.md:2: The Big Page  (word: Big)");
        expect(res.stdout).toContain("page.md:2: The Big Page  (word: Page)");
        expect(res.stdout).toContain("page.md:7: Getting Started  (word: Started)");
        expect(res.stdout).not.toContain("docs/page.md");
        expect(res.stderr).toContain("docs-check headings: 3 word(s)");
        expect(res.status).toBe(1);
      });
    });

    it("reads the link texts of SUMMARY.md", async () => {
      await withFixture("summary-fail", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain("SUMMARY.md:3: Getting Started  (word: Started)");
        expect(res.stdout).not.toContain("Fine label");
        expect(res.status).toBe(1);
      });
    });

    it("takes extra words from the extra-words file, phrases too", async () => {
      await withFixture("extra-words", async (ws) => {
        const without = await runMain(["docs"], ws);
        expect(without.stdout).toContain("page.md:3: Using Acme tools  (word: Acme)");
        expect(without.stdout).toContain("page.md:5: Acme Cloud console  (word: Cloud)");
        expect(without.status).toBe(1);

        const withWords = await runMain(["docs", "--extra-words", "words.txt"], ws);
        expect(withWords.stdout).not.toContain("Acme");
        expect(withWords.status).toBe(0);
      });
    });

    it("keeps the words of the shipped list", async () => {
      await withFixture("pass", async (ws) => {
        // "Kubernetes" in pass/docs/README.md is only allowed by the shipped heading-words.txt.
        const res = await runMain(["docs"], ws);
        expect(res.stdout).not.toContain("Kubernetes");
        expect(res.status).toBe(0);
      });
    });
  });

  describe("guideline-links", () => {
    it("passes with no link to pyck-ai/guidelines", async () => {
      await withFixture("pass", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain(
          "docs-check guideline-links: no link to the company guidelines in 3 pages",
        );
        expect(res.status).toBe(0);
      });
    });

    it("fails on a link and on a local path, code fences included, not on look-alike repos", async () => {
      await withFixture("guideline-fail", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain("page.md:3: github.com/pyck-ai/guidelines");
        expect(res.stdout).toContain("page.md:6: .pyck/guidelines");
        expect(res.stdout).not.toContain("page.md:9");
        expect(res.stderr).toContain("docs-check guideline-links: 2 link(s)");
        expect(res.status).toBe(1);
      });
    });
  });

  describe("self-links", () => {
    it("fails on a github.com URL of a file or folder of the repository, naming the relative link", async () => {
      await withFixture("self-links", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stdout).toContain(
          "guide/page.md:3: https://github.com/pyck-ai/example/blob/main/docs/other.md#intro  (write: ../other.md#intro)",
        );
        expect(res.stdout).toContain(
          "guide/page.md:3: https://github.com/pyck-ai/example/tree/main/docs/ref  (write: ../ref/)",
        );
        expect(res.stdout).toContain(
          "guide/page.md:5: https://github.com/pyck-ai/example/blob/release/v1/docs/other.md  (write: ../other.md)",
        );
        // A branch link, another repository, a look-alike name, inline code and a code fence are no findings.
        expect(res.stdout).not.toMatch(/page\.md:(7|10):/);
        expect(res.stderr).toContain(
          "docs-check self-links: 3 github.com link(s) to a file of pyck-ai/example itself.",
        );
        expect(res.status).toBe(1);
      });
    });

    it("passes when the docs link to no file of their own repository", async () => {
      await withFixture("self-links", async (ws) => {
        const res = await runMain(["docs"], ws, { GITHUB_REPOSITORY: "pyck-ai/other" });
        expect(res.stdout).toContain(
          "docs-check self-links: no github.com link to a file of pyck-ai/other in 3 pages",
        );
        expect(res.status).toBe(0);
      });
    });

    it("takes the repository from --repo before GITHUB_REPOSITORY", async () => {
      await withFixture("self-links", async (ws) => {
        const res = await runMain(["docs", "--repo", "pyck-ai/other"], ws);
        expect(res.status).toBe(0);
      });
    });

    it("takes the repository from the origin remote when nothing else names it", async () => {
      await withFixture("self-links", async (ws) => {
        spawnSync("git", ["init", "-q", ws]);
        spawnSync("git", [
          "-C",
          ws,
          "remote",
          "add",
          "origin",
          "git@github.com:pyck-ai/example.git",
        ]);
        const res = await runMain(["docs"], ws, { GITHUB_REPOSITORY: "" });
        expect(res.stderr).toContain(
          "docs-check self-links: 3 github.com link(s) to a file of pyck-ai/example itself.",
        );
      });
    });

    it("fails with a usage error when no repository can be found", async () => {
      await withFixture("self-links", async (ws) => {
        const res = await runMain(["docs"], ws, { GITHUB_REPOSITORY: "" });
        expect(res.stderr).toContain("docs-check: cannot tell the repository");
        expect(res.status).toBe(2);
      });
    });
  });

  describe("dashes and source links", () => {
    const pages = (files: Record<string, string>) =>
      withFixture("empty", async (ws) => {
        for (const [name, text] of Object.entries(files)) {
          mkdirSync(join(ws, name, ".."), { recursive: true });
          writeFileSync(join(ws, name), text);
        }
        return runMain(["docs"], ws, {}, () => []);
      });

    it("fails on an em or en dash in prose and names the fix, not in code", async () => {
      const res = await pages({
        "docs/a.md":
          "# A page\n\nOne \u2014 two.\n\nThree \u2013 four `five \u2014 six`.\n\n```\nseven \u2014 eight\n```\n",
      });
      expect(res.stdout).toContain(
        "a.md:3: em dash (U+2014) (restructure the sentence, do not swap in a hyphen)",
      );
      expect(res.stdout).toContain("a.md:5: en dash (U+2013) (restructure");
      expect(res.stdout).not.toMatch(/a\.md:(7|8|9):/);
      expect(res.stderr).toContain("docs-check dashes: 2 em or en dash(es) in prose");
      expect(res.status).toBe(1);
    });

    it("fails on a relative link or a blob URL to a source file, not on pages and pictures", async () => {
      const res = await pages({
        "docs/a.md":
          "# A page\n\n[go](../backend/main.go) [sql](q.sql#L3) [page](b.md) ![pic](pic.png) [dir](../backend/)\n" +
          "[blob](https://github.com/pyck-ai/example/blob/main/ci.yaml#L1) [other](https://github.com/acme/x/blob/main/a.go)\n" +
          "`[code](x.go)`\n",
        "docs/b.md": "# B\n",
      });
      expect(res.stdout).toContain(
        "a.md:3: link to the source file ../backend/main.go (name the file",
      );
      expect(res.stdout).toContain("a.md:3: link to the source file q.sql");
      expect(res.stdout).toContain(
        "a.md:4: link to the source file https://github.com/pyck-ai/example/blob/main/ci.yaml",
      );
      expect(res.stdout).not.toMatch(/b\.md|pic\.png|backend\/ |acme|x\.go/);
      expect(res.stderr).toContain("docs-check source-links: 3 link(s) to a source file");
      expect(res.status).toBe(1);
    });

    it("passes on a page without dashes and source links", async () => {
      const res = await pages({
        "docs/a.md": "# A page\n\nSee [b](b.md).\n",
        "docs/b.md": "# B\n",
      });
      expect(res.stdout).toContain("docs-check dashes: no em or en dash in the prose of 2 pages");
      expect(res.stdout).toContain("docs-check source-links: no link to a source file in 2 pages");
      expect(res.status).toBe(0);
    });
  });

  describe("markers", () => {
    it("fails on a malformed marker anywhere below the docs root, AGENTS.md and dot folders included", async () => {
      const res = await withFixture("empty", async (ws) => {
        mkdirSync(join(ws, "docs", ".hidden"), { recursive: true });
        writeFileSync(join(ws, "docs", "a.md"), "# A page\n");
        writeFileSync(join(ws, "docs", "AGENTS.md"), "# Agents\n\nText <!-- internal --> text\n");
        writeFileSync(join(ws, "docs", ".hidden", "b.md"), "<!-- internal -->\nopen\n");
        return runMain(["docs", "--docs-root", "docs"], ws, {}, () => []);
      });
      expect(res.stdout).toContain("docs/AGENTS.md:3: markers: Text <!-- internal --> text");
      expect(res.stdout).toContain(
        "docs/.hidden/b.md:1: markers: <!-- internal --> is never closed by <!-- /internal -->",
      );
      expect(res.stderr).toContain("docs-check markers: 2 finding(s)");
      expect(res.status).toBe(1);
    });
  });

  describe("visibility", () => {
    // The visibility fixtures hold a `docs/` folder: internal by default, public only with `public: true`.
    const visibility = (fixture: string, extra: string[] = [], path = "docs") =>
      withFixture(fixture, (ws) =>
        runMain([path, "--docs-root", "docs", ...extra], ws, {}, () => []),
      );
    const wrong = (text: string, key: string) =>
      `${text} (wrong form: write exactly "${key}: true" or "${key}: false", lowercase, no quotes)`;

    it("passes with public, draft and internal pages, a page below a folder named internal and blocks", async () => {
      const res = await visibility("visibility-pass");
      expect(res.stdout).toContain(
        "docs-check visibility: 6 pages, 4 public, 2 internal, 1 draft, no finding",
      );
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
    });

    it("skips AGENTS.md and CLAUDE.md: no flag needed, no other check reads them", async () => {
      await withFixture("visibility-pass", async (ws) => {
        // Neither file has front matter, and AGENTS.md has a Title Case heading.
        copyFileSync(join(ws, "docs", "AGENTS.md"), join(ws, "docs", "CLAUDE.md"));
        const seen: string[][] = [];
        const res = await runMain(["docs", "--docs-root", "docs"], ws, {}, ({ files }) => {
          seen.push(files);
          return [];
        });
        expect(seen[0]).not.toContain("AGENTS.md");
        expect(seen[0]).not.toContain("CLAUDE.md");
        expect(res.stdout).toContain("6 pages, 4 public, 2 internal, 1 draft");
        expect(res.stdout).not.toContain("AGENTS.md");
        expect(res.status).toBe(0);
      });
    });

    it("fails on a flag in another form: capital letter, quotes", async () => {
      const res = await visibility("visibility-fail");
      expect(res.stdout).toContain(`forms.md:2: visibility: ${wrong("Public: true", "public")}`);
      expect(res.stdout).toContain(`forms.md:4: visibility: ${wrong('draft: "true"', "draft")}`);
    });

    it("fails on a flag written twice", async () => {
      const res = await visibility("visibility-fail");
      expect(res.stdout).toContain(
        "twice.md:4: visibility: public: key twice, public: true (first on line 2; write it once)",
      );
      expect(res.stdout).toContain(
        "twice.md:6: visibility: draft: key twice, draft: true (first on line 5; write it once)",
      );
    });

    it("fails on the retired access key", async () => {
      const res = await visibility("visibility-fail");
      expect(res.stdout).toContain(
        "retired.md:2: visibility: access: public (retired: use `public: true` or remove the line)",
      );
    });

    it("fails on nested, unopened, unclosed and not-alone markers, and reads none in a code fence", async () => {
      const res = await visibility("visibility-fail");
      const at = (line: number, text: string) =>
        expect(res.stdout).toContain(`markers.md:${line}: markers: ${text}`);
      at(9, "<!-- internal --> inside the block opened on line 7 (blocks are not nested)");
      at(12, "<!-- /internal --> with no <!-- internal --> before it");
      at(13, "<!-- /internal --> with no <!-- internal --> before it");
      at(15, "Text <!-- internal --> on a line with other text. (an internal marker is alone");
      at(17, "<!-- internal --> is never closed by <!-- /internal -->");
      expect(res.stdout).not.toMatch(/markers\.md:(21|22):/);
    });

    it("fails on a link from a public page to an internal or draft page, outside a block only", async () => {
      const res = await visibility("visibility-fail");
      expect(res.stdout).toContain(
        "links.md:7: visibility: link to team.md, an internal page (not in the public copy; write plain text, or put the link inside an internal block)",
      );
      expect(res.stdout).toContain(
        "links.md:7: visibility: link to draft.md, a draft page (not in the public copy; write plain text, or put the link inside an internal block)",
      );
      // A link to nothing, to a folder or to an image, and a link inside a block, are no findings.
      expect(res.stdout).not.toContain("gone.md");
      expect(res.stdout).not.toContain("pic.png");
      expect(res.stdout).not.toMatch(/links\.md:(9|12):/);
    });

    it("lets internal pages link to public ones, and skips absolute URLs, anchors, code and fences", async () => {
      const res = await visibility("visibility-pass");
      expect(res.stdout).not.toContain("not in the public copy");
      expect(res.status).toBe(0);
    });

    it("reports the count and exits 1", async () => {
      const res = await visibility("visibility-fail");
      expect(res.stderr).toMatch(/docs-check visibility: 7 finding\(s\)\. A page is public only/);
      expect(res.stderr).toMatch(
        /docs-check markers: 5 finding\(s\)\. An internal marker is alone/,
      );
      expect(res.status).toBe(1);
    });

    it("prints a note and passes when docs-root is missing", async () => {
      const res = await withFixture("pass", (ws) =>
        runMain(["docs", "--docs-root", "nope"], ws, {}, () => []),
      );
      expect(res.stdout).toContain("docs-check visibility: no docs folder, nothing checked");
      expect(res.status).toBe(0);
    });

    it("rejects the removed --public-path option", async () => {
      const res = await visibility("visibility-pass", ["--public-path", "docs"]);
      expect(res.stderr).toContain("docs-check: unknown option --public-path");
      expect(res.status).toBe(2);
    });

    it("takes docs-root from the input in GitHub Actions", async () => {
      const res = await withFixture("visibility-fail", (ws) =>
        runMain([], ws, { GITHUB_ACTIONS: "true", INPUT_PATH: "docs", "INPUT_DOCS-ROOT": "docs" }),
      );
      expect(res.stdout).toContain("retired.md:2: visibility: access: public (retired");
    });

    it("defaults docs-root to docs", async () => {
      const res = await withFixture("visibility-pass", (ws) =>
        runMain([], ws, { GITHUB_ACTIONS: "true", INPUT_PATH: "docs", "INPUT_DOCS-ROOT": "" }),
      );
      expect(res.stdout).toContain(
        "docs-check visibility: 6 pages, 4 public, 2 internal, 1 draft, no finding",
      );
    });
  });

  describe("privacy", () => {
    // The privacy fixtures hold a `docs/` folder; all names in them are made up.
    const privacy = (fixture: string, extra: string[] = []) =>
      withFixture(fixture, (ws) =>
        runMain(["docs", "--docs-root", "docs", ...extra], ws, {}, () => []),
      );

    it("passes on allowed hosts, *.localhost, staging-area prose and a skipped internal page", async () => {
      const res = await privacy("privacy-pass", [
        "--privacy-allow",
        "allow.txt",
        "--privacy-deny",
        "deny.txt",
      ]);
      expect(res.stdout).toContain("docs-check privacy: 2 pages, no finding");
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
    });

    it("fails on a host or address that only the privacy-allow file allows, when it is not given", async () => {
      const res = await privacy("privacy-pass");
      expect(res.stdout).toContain("extra.md:8: privacy: extra-thing.pyck.cloud (host under");
      expect(res.stdout).toContain("extra.md:8: privacy: press@pyck.io (email address at pyck.io");
      expect(res.stdout).toContain(
        "extra.md:11: privacy: pyck-test-sample-key (environment name pattern",
      );
      expect(res.stdout).not.toContain("guide.md");
      expect(res.status).toBe(1);
    });

    it("fails on a name of the same shape that the privacy-allow file does not list", async () => {
      const res = await privacy("privacy-pass", [
        "--privacy-allow",
        "allow-other-name.txt",
        "--privacy-deny",
        "deny.txt",
      ]);
      expect(res.stdout).toContain(
        "extra.md:11: privacy: pyck-test-sample-key (environment name pattern",
      );
      expect(res.status).toBe(1);
    });

    it("fails on a host below our domains, in prose, a URL, a code block and the front matter", async () => {
      const res = await privacy("privacy-fail");
      const host = (at: string, name: string, domain: string) =>
        expect(res.stdout).toContain(
          `${at}: privacy: ${name} (host under ${domain} is not on the allow list`,
        );
      host("page.md:8", "secret-thing.pyck.cloud", "pyck.cloud");
      host("page.md:9", "Admin.Secret-Thing.PYCK.io", "pyck.io");
      host("page.md:9", "a.b.pyck.ai", "pyck.ai");
      host("page.md:19", "secret-thing.pyck.cloud", "pyck.cloud");
      host("front.md:4", "front-thing.pyck.cloud", "pyck.cloud");
      host("page.md:24", "a.b.api.pyck.ai", "pyck.ai");
      host("page.md:24", "stock.pyck.cloud", "pyck.cloud");
      expect(res.stdout).not.toContain("privacy: api.pyck.ai");
      expect(res.stdout).toContain("or add a public host to privacy-allow");
      expect(res.stdout).toContain("Use a placeholder, move the detail to an internal page");
    });

    it("says that an environment sub-domain of our domains is covered by the host rule", async () => {
      const res = await privacy("privacy-fail");
      expect(res.stdout).toContain("page.md:10: privacy: dev.pyck.dev (host under pyck.dev");
      expect(res.stdout).toContain("a dev. sub-domain names an environment");
      expect(res.stdout).toContain(
        "page.md:10: privacy: sample-env.pyck.cloud (host under pyck.cloud",
      );
    });

    it("fails on environment and cluster name patterns, with or without a suffix", async () => {
      const res = await privacy("privacy-fail");
      for (const m of [
        "page.md:11: privacy: pyck-dev-sample (",
        "page.md:11: privacy: pyck-prod-sample (",
        "page.md:11: privacy: Pyck-Nonprod (environment name pattern pyck-<",
        "page.md:12: privacy: pyck-test-alpha (",
        "page.md:12: privacy: pyck-demo-sample (",
        "page.md:12: privacy: pyck-staging-foo (",
        "page.md:13: privacy: eu-central-sample (cluster or region name pattern eu-*",
        "page.md:13: privacy: eu-sample (",
        "page.md:13: privacy: eu-sample-admin (",
        "page.md:14: privacy: lab-nonprod-1 (environment name pattern *nonprod*",
      ]) {
        expect(res.stdout).toContain(m);
      }
      expect(res.stdout).not.toContain("privacy: eu-west-1");
      expect(res.stdout).not.toContain("privacy: eu-central-1");
      expect(res.stdout).not.toContain("privacy: EU-wide");
      expect(res.stdout).toContain("Use a placeholder, move the detail to an internal page");
    });

    it("fails on an address at our domains that is not on the list, not on support@pyck.io", async () => {
      const res = await privacy("privacy-fail");
      expect(res.stdout).toContain(
        "page.md:15: privacy: boss@pyck.cloud (email address at pyck.cloud",
      );
      expect(res.stdout).toContain("page.md:15: privacy: Ops@Pyck.IO (email address at pyck.io");
      expect(res.stdout).not.toContain("support@pyck.io (");
      // The host part of an address is not reported a second time.
      expect(res.stdout).not.toContain("privacy: pyck.cloud");
    });

    it("fails on the words and regexes of the privacy-deny file, whole words only, any case", async () => {
      const res = await privacy("privacy-fail", ["--privacy-deny", "deny.txt"]);
      expect(res.stdout).toContain(
        "page.md:22: privacy: widget-secret (on the repo's privacy-deny list (widget-secret)",
      );
      expect(res.stdout).toContain(
        "page.md:22: privacy: gizmo-42 (on the repo's privacy-deny list (/gizmo-\\d+/)",
      );
      expect(res.stdout).toContain("page.md:22: privacy: Widget-Secret (");
    });

    it("reads no page below an internal/ folder", async () => {
      const res = await privacy("privacy-fail");
      expect(res.stdout).not.toContain("skipped.md");
      expect(res.stdout).not.toContain("internal/");
    });

    it("reports the count and exits 1", async () => {
      const res = await privacy("privacy-fail");
      expect(res.stderr).toMatch(
        /docs-check privacy: \d+ finding\(s\)\. Public pages name no host/,
      );
      expect(res.stderr).toContain("add a public host to privacy-allow");
      expect(res.status).toBe(1);
    });

    it("takes the files from the inputs in GitHub Actions", async () => {
      const res = await withFixture("privacy-pass", (ws) =>
        runMain([], ws, {
          GITHUB_ACTIONS: "true",
          INPUT_PATH: "docs",
          "INPUT_DOCS-ROOT": "docs",
          "INPUT_PRIVACY-ALLOW": "allow.txt",
          "INPUT_PRIVACY-DENY": "deny.txt",
        }),
      );
      expect(res.stdout).toContain("docs-check privacy: 2 pages, no finding");
      expect(res.status).toBe(0);
    });

    it("fails with exit 2 on a missing file or a regex that does not compile", async () => {
      const missing = await privacy("privacy-pass", ["--privacy-allow", "nope.txt"]);
      expect(missing.stderr).toContain('docs-check: privacy-allow file "nope.txt" is not a file');
      expect(missing.status).toBe(2);
      const bad = await withFixture("privacy-pass", async (ws) => {
        writeFileSync(join(ws, "bad.txt"), "/(/\n");
        return runMain(["docs", "--docs-root", "docs", "--privacy-deny", "bad.txt"], ws);
      });
      expect(bad.stderr).toContain("docs-check: privacy-deny entry /(/ is not a regex");
      expect(bad.status).toBe(2);
    });

    it("passes with a note when docs-root is missing", async () => {
      const res = await withFixture("pass", (ws) =>
        runMain(["docs", "--docs-root", "nope"], ws, {}, () => []),
      );
      expect(res.stdout).toContain("docs-check privacy: no docs folder, nothing checked");
    });
  });

  describe("files read", () => {
    it("skips dot entries, for every check", async () => {
      await withFixture("dot-entries", async (ws) => {
        const seen: string[][] = [];
        const res = await runMain(["docs"], ws, {}, ({ files }) => (seen.push(files), []));
        expect(seen).toEqual([["page.md"]]);
        expect(res.stdout).not.toContain("dot.md");
        expect(res.status).toBe(0);
      });
    });

    it("reads a folder named internal like any other folder", async () => {
      await withFixture("internal-folder", async (ws) => {
        const seen: string[][] = [];
        const res = await runMain(["docs"], ws, {}, ({ files }) => (seen.push(files), []));
        expect(seen).toEqual([["internal/page.md", "page.md"]]);
        expect(res.stdout).toContain("internal/page.md:1: Bad Heading Here  (word: Heading)");
        expect(res.stdout).toContain("internal/page.md:3: github.com/pyck-ai/guidelines");
        expect(res.status).toBe(1);
      });
    });

    it("skips a symlinked Markdown file", async () => {
      await withFixture("pass", async (ws) => {
        symlinkSync(join(ws, "docs", "guide.md"), join(ws, "docs", "link.md"));
        const seen: string[][] = [];
        await runMain(["docs"], ws, {}, ({ files }) => (seen.push(files), []));
        expect(seen[0]).toEqual(["README.md", "SUMMARY.md", "guide.md"]);
      });
    });
  });

  describe("bad path", () => {
    it("fails on a missing folder", async () => {
      await withFixture("pass", async (ws) => {
        const res = await runMain(["nope"], ws);
        expect(res.stderr).toContain("docs-check: not a directory: nope");
        expect(res.status).toBe(2);
      });
    });

    it("fails on a folder with no Markdown file to check", async () => {
      await withFixture("empty", async (ws) => {
        const res = await runMain(["docs"], ws);
        expect(res.stderr).toContain("docs-check: no Markdown file to check in docs");
        expect(res.status).toBe(2);
      });
    });

    it("fails on an extra-words file that does not exist", async () => {
      await withFixture("pass", async (ws) => {
        const res = await runMain(["docs", "--extra-words", "missing.txt"], ws);
        expect(res.stderr).toContain('extra-words file "missing.txt" is not a file');
        expect(res.status).toBe(2);
      });
    });
  });

  describe("inputs in GitHub Actions", () => {
    const actionsEnv = (extra: Record<string, string> = {}) => ({
      GITHUB_ACTIONS: "true",
      ...extra,
    });

    it("defaults path to docs", async () => {
      await withFixture("headings-fail", async (ws) => {
        const res = await runMain([], ws, actionsEnv());
        expect(res.stdout).toContain("page.md:7:");
        expect(res.status).toBe(1);
      });
    });

    it("reads INPUT_PATH and INPUT_EXTRA-WORDS", async () => {
      await withFixture("extra-words", async (ws) => {
        const res = await runMain(
          [],
          ws,
          actionsEnv({ INPUT_PATH: "docs", "INPUT_EXTRA-WORDS": "words.txt" }),
        );
        expect(res.status).toBe(0);
      });
    });

    it("passes INPUT_MARKDOWNLINT-CONFIG to markdownlint", async () => {
      await withFixture("pass", async (ws) => {
        const configs: string[] = [];
        await runMain(
          [],
          ws,
          actionsEnv({ "INPUT_MARKDOWNLINT-CONFIG": "docs/SUMMARY.md" }),
          ({ config }) => (configs.push(config), []),
        );
        expect(configs).toEqual([join(ws, "docs", "SUMMARY.md")]);
      });
    });

    it("uses the shipped config when none is given", async () => {
      await withFixture("pass", async (ws) => {
        const configs: string[] = [];
        await runMain(["docs"], ws, {}, ({ config }) => (configs.push(config), []));
        expect(configs).toEqual([join(root, "docs-check", "markdownlint-cli2.yaml")]);
      });
    });
  });

  describe("lintCommand", () => {
    const spec = "markdownlint-cli2@0.23.1";
    const execPath = "/runner/externals/node24/bin/node";
    const cli = "/runner/externals/node24/lib/node_modules/npm/bin/npx-cli.js";
    const lookups = (files: string[]) => ({
      execPath,
      pathEnv: "/usr/local/bin::/usr/bin",
      exists: (f: string) => files.includes(f),
      realpath: (f: string) => (f === "/runner/externals/node24/bin/npx" ? cli : f),
    });

    it("prefers bunx on PATH over every npx", () => {
      const { cmd, args } = lintCommand(
        lookups(["/usr/bin/bunx", "/runner/externals/node24/bin/npx", "/usr/bin/npx"]),
      );
      expect(cmd).toBe("/usr/bin/bunx");
      expect(args).toEqual([spec]);
    });

    it("takes the first bunx on PATH and skips an empty PATH entry", () => {
      const { cmd } = lintCommand(lookups(["/usr/local/bin/bunx", "/usr/bin/bunx"]));
      expect(cmd).toBe("/usr/local/bin/bunx");
    });

    it("runs the npx-cli.js of the running Node with that Node when there is no bunx", () => {
      const { cmd, args } = lintCommand(
        lookups(["/runner/externals/node24/bin/npx", "/usr/bin/npx"]),
      );
      expect(cmd).toBe(execPath);
      expect(args).toEqual([cli, "--yes", spec]);
    });

    it("falls back to npx on PATH when there is neither, and says what was tried", () => {
      const { cmd, args, tried } = lintCommand(lookups([]));
      expect(cmd).toBe("npx");
      expect(args).toEqual(["--yes", spec]);
      expect(tried.join("\n")).toContain("bunx on PATH: not found");
      expect(tried.join("\n")).toContain(`npx next to ${execPath}: not found`);
    });

    it("does not run a bundled npx that does not resolve to a JavaScript file", () => {
      const { cmd } = lintCommand({
        ...lookups(["/runner/externals/node24/bin/npx"]),
        realpath: (f: string) => f,
      });
      expect(cmd).toBe("npx");
    });

    it("finds no bunx when PATH is empty", () => {
      const { cmd } = lintCommand({ ...lookups(["/bunx"]), pathEnv: "" });
      expect(cmd).toBe("npx");
    });
  });

  // Starts the real script and the real, pinned markdownlint-cli2 through bunx or npx.
  describe("markdownlint (real markdownlint-cli2 0.23.1)", { timeout: 120_000 }, () => {
    it("passes on clean Markdown and prints the summary", async () => {
      await withFixture("pass", (ws) => {
        const res = spawnScript(["docs"], ws);
        expect(res.stdout).toContain(
          "docs-check markdownlint: markdownlint 0.23.1: no finding in 3 files",
        );
        expect(res.status).toBe(0);
      });
    });

    it("fails with file:line findings relative to path", async () => {
      await withFixture("lint-fail", (ws) => {
        const res = spawnScript(["docs"], ws);
        expect(res.stdout).toMatch(/^page\.md:3: MD040\/fenced-code-language /m);
        expect(res.stderr).toContain("docs-check markdownlint: 1 markdownlint finding(s)");
        expect(res.status).toBe(1);
      });
    });

    it("uses the config given with --markdownlint-config instead of the shipped one", async () => {
      await withFixture("lint-config", (ws) => {
        const res = spawnScript(["docs", "--markdownlint-config", "config.yaml"], ws);
        expect(res.stdout).not.toContain("MD040");
        expect(res.status).toBe(0);
      });
    });

    it("fails with the tool's message on a config it cannot read", async () => {
      await withFixture("pass", (ws) => {
        const res = spawnScript(["docs", "--markdownlint-config", "missing.yaml"], ws);
        expect(res.stderr).toContain("is not a file");
        expect(res.status).toBe(2);
      });
    });

    it("does not lint a file in a dot folder", async () => {
      await withFixture("dot-entries", (ws) => {
        const res = spawnScript(["docs"], ws);
        expect(res.stdout).not.toContain("dot.md");
        expect(res.status).toBe(0);
      });
    });
  });
});
