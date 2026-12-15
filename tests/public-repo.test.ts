import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../docs-check/check.mjs";
import { repoRefs, repoVisibility } from "../docs-check/public-repo.mjs";

// The public-repo check: what a public repository may hold in its Markdown files. Each test builds a small
// repository in a temp folder (not a git checkout, so every *.md below it is read) and injects `fetch`, so no
// test touches the network. The GitHub API is faked: `repos` maps a repository name to "public", "private" or
// "error" (the request fails).

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const ws = mkdtempSync(join(tmpdir(), "public-repo-tests-"));
  dirs.push(ws);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, name)), { recursive: true });
    writeFileSync(join(ws, name), text);
  }
  return ws;
}

type Api = Record<string, "public" | "private" | "error">;

function fakeFetch(repos: Api, seen: { url: string; auth: string | undefined }[] = []) {
  return async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, auth: init.headers.Authorization });
    const name = decodeURIComponent(url.split("/repos/pyck-ai/")[1] ?? "");
    const state = repos[name];
    if (state === "error") throw new Error("offline");
    if (!state) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ private: state === "private" }), { status: 200 });
  };
}

const PUB = "---\npublic: true\n---\n";

async function run(
  ws: string,
  argv: string[] = [],
  repos: Api = {},
  env: Record<string, string> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const status = await main({
    argv: ["--only", "public-repo", ...argv],
    env: { GITHUB_ACTIONS: "", ...env },
    cwd: ws,
    // The mode is on by --only; fetch is the fake GitHub API.
    fetch: fakeFetch(repos) as unknown as typeof fetch,
    log: (l: string) => out.push(l),
    error: (l: string) => err.push(l),
  });
  return { status, out: out.join("\n"), err: err.join("\n") };
}

describe("public-repo check", () => {
  describe("pages below the docs root", () => {
    it("passes when every page says public: true and is no draft", async () => {
      const ws = repo({ "docs/a.md": `${PUB}# A\n`, "docs/sub/b.md": `${PUB}# B\n` });
      const res = await run(ws);
      expect(res.out).toContain("docs-check public-repo: 2 files, no internal page");
      expect(res.status).toBe(0);
    });

    it("fails on a page with no public key, public: false and a draft", async () => {
      const ws = repo({
        "docs/none.md": "# No front matter\n",
        "docs/key.md": "---\ntitle: x\n---\n# Key\n",
        "docs/no.md": "---\ntitle: x\npublic: false\n---\n# No\n",
        "docs/draft.md": `---\npublic: true\ndraft: true\n---\n# Draft\n`,
      });
      const res = await run(ws);
      expect(res.out).toContain(
        "docs/none.md:1: public-repo: page without `public: true` in a public repository",
      );
      expect(res.out).toContain("docs/key.md:1: public-repo: page without `public: true`");
      expect(res.out).toContain(
        "docs/no.md:3: public-repo: `public: false` page in a public repository",
      );
      expect(res.out).toContain("docs/draft.md:3: public-repo: draft page in a public repository");
      expect(res.err).toContain("docs-check public-repo: 4 finding(s)");
      expect(res.status).toBe(1);
    });

    it("fails on a folder named internal like on any other folder, and keeps a public page there", async () => {
      const ws = repo({
        "docs/internal/page.md": "# internal folder\n",
        "docs/internal/ok.md": `${PUB}# Fine\n`,
      });
      const res = await run(ws);
      expect(res.out).toContain("docs/internal/page.md:1: public-repo: page without");
      expect(res.out).not.toContain("docs/internal/ok.md");
    });

    it("reads the flag errors and the retired access key of the other files, not twice below docs", async () => {
      const ws = repo({ "README.md": "---\naccess: public\n---\n# R\n" });
      const res = await run(ws);
      expect(res.out).toContain("README.md:2: public-repo: access: public (retired");
    });
  });

  describe("files outside the docs root", () => {
    it("lets a README and an AGENTS.md with no front matter pass", async () => {
      const ws = repo({ "README.md": "# Readme\n", "pkg/AGENTS.md": "# Agents\n" });
      const res = await run(ws);
      expect(res.status).toBe(0);
      expect(res.out).toContain("2 files");
    });

    it("fails on public: false and draft: true", async () => {
      const ws = repo({
        "README.md": "---\npublic: false\n---\n# R\n",
        "pkg/NOTES.md": "---\ndraft: true\n---\n# N\n",
      });
      const res = await run(ws);
      expect(res.out).toContain(
        "README.md:2: public-repo: `public: false` page in a public repository",
      );
      expect(res.out).toContain("pkg/NOTES.md:2: public-repo: draft page in a public repository");
      expect(res.status).toBe(1);
    });

    it("skips the paths of --public-skip", async () => {
      const ws = repo({ "README.md": "# R\n", "vendor/x/NOTES.md": "---\npublic: false\n---\n" });
      expect((await run(ws)).status).toBe(1);
      const res = await run(ws, ["--public-skip", "vendor/"]);
      expect(res.out).toContain("1 files");
      expect(res.status).toBe(0);
    });
  });

  describe("internal blocks", () => {
    it("fails on any marker, in a public page and in a README", async () => {
      const ws = repo({
        "docs/a.md": `${PUB}text\n<!-- internal -->\nsecret\n<!-- /internal -->\n`,
        "README.md": "# R\n<!-- internal -->\nx\n<!-- /internal -->\n",
      });
      const res = await run(ws);
      expect(res.out).toContain("docs/a.md:5: public-repo: internal marker in a public repository");
      expect(res.out).toContain("docs/a.md:7: public-repo: internal marker");
      expect(res.out).toContain("README.md:2: public-repo: internal marker");
      expect(res.status).toBe(1);
    });

    it("reads a marker in a code fence as text", async () => {
      const ws = repo({ "docs/a.md": `${PUB}\`\`\`md\n<!-- internal -->\n\`\`\`\n` });
      expect((await run(ws)).status).toBe(0);
    });

    it("names a malformed marker outside the docs root", async () => {
      const ws = repo({ "README.md": "# R\ntext <!-- internal --> more\n" });
      const res = await run(ws);
      expect(res.out).toContain(
        "README.md:2: public-repo: text <!-- internal --> more (an internal marker is alone",
      );
    });
  });

  describe("relative links", () => {
    it("fails on a link to a page that is not public, from a README and from a public page", async () => {
      const ws = repo({
        "README.md": "# R\n\nSee [the notes](docs/notes.md#x) and [the draft](docs/draft.md).\n",
        "docs/pub.md": `${PUB}A [link](notes.md).\n`,
        "docs/notes.md": "---\npublic: false\n---\n# Notes\n",
        "docs/draft.md": "---\npublic: true\ndraft: true\n---\n",
      });
      const res = await run(ws);
      expect(res.out).toContain(
        "README.md:3: public-repo: link to docs/notes.md, a `public: false` page (a public repository holds no internal page, nor a reference to one",
      );
      expect(res.out).toContain("README.md:3: public-repo: link to docs/draft.md, a draft page");
      expect(res.out).toContain(
        "docs/pub.md:4: public-repo: link to notes.md, a `public: false` page",
      );
      expect(res.status).toBe(1);
    });

    it("passes on links to public pages, to other files, to code and to nothing", async () => {
      const ws = repo({
        "README.md":
          "# R\n[ok](docs/a.md) [pic](pic.png) [gone](docs/gone.md) [web](https://example.com/x.md) `[c](docs/b.md)`\n",
        "docs/a.md": `${PUB}# A\n`,
        "docs/b.md": "# internal\n",
      });
      const res = await run(ws);
      expect(res.out).not.toContain("README.md");
      // The target page itself is still a finding (it is below the docs root with no flag).
      expect(res.out).toContain("docs/b.md:1: public-repo: page without");
    });

    it("also fails on a link inside an internal block: the block is no cover in a public repository", async () => {
      const ws = repo({
        "docs/a.md": `${PUB}<!-- internal -->\n[x](b.md)\n<!-- /internal -->\n`,
        "docs/b.md": "# internal\n",
      });
      const res = await run(ws);
      expect(res.out).toContain("docs/a.md:5: public-repo: link to b.md");
    });
  });

  describe("pyck-ai repositories", () => {
    const readme = (...urls: string[]) => repo({ "README.md": `# R\n${urls.join("\n")}\n` });

    it("passes a repository the GitHub API shows as public", async () => {
      const ws = readme("See https://github.com/pyck-ai/open-thing/blob/main/x.go.");
      const res = await run(ws, [], { "open-thing": "public" });
      expect(res.status).toBe(0);
    });

    it("fails a private repository and a name the API does not know, with every place it is named", async () => {
      const ws = repo({
        "README.md": "# R\nhttps://github.com/pyck-ai/secret-repo/issues/1\n",
        "docs/a.md": `${PUB}[x](git@github.com:pyck-ai/Secret-Repo.git) and github.com/pyck-ai/gone\n`,
      });
      const res = await run(ws, [], { "secret-repo": "private" });
      expect(res.out).toContain("README.md:2: public-repo: pyck-ai/secret-repo is not public");
      expect(res.out).toContain("docs/a.md:4: public-repo: pyck-ai/secret-repo is not public");
      expect(res.out).toContain("docs/a.md:4: public-repo: pyck-ai/gone is not public");
      expect(res.status).toBe(1);
    });

    it("also reads raw.githubusercontent.com and api.github.com URLs", () => {
      expect(
        repoRefs(
          "https://raw.githubusercontent.com/pyck-ai/a/main/x https://api.github.com/repos/pyck-ai/b/pulls github.com/other/c",
        ).map((r) => r.repo),
      ).toEqual(["a", "b"]);
    });

    it("is an error naming --public-repos when the API cannot be reached", async () => {
      const ws = readme("https://github.com/pyck-ai/some-repo");
      const res = await run(ws, [], { "some-repo": "error" });
      expect(res.out).toContain(
        "README.md:2: public-repo: cannot tell whether pyck-ai/some-repo is public (no answer from the GitHub API; pass the known public repositories with --public-repos a,b,c",
      );
      expect(res.status).toBe(1);
    });

    it("trusts --public-repos without asking the API, and this repository itself", async () => {
      const ws = readme("https://github.com/pyck-ai/some-repo", "https://github.com/pyck-ai/me");
      const res = await run(
        ws,
        ["--public-repos", "pyck-ai/some-repo, other", "--repo", "pyck-ai/me"],
        {
          "some-repo": "error",
          me: "error",
        },
      );
      expect(res.status).toBe(0);
    });

    it("asks once per repository, with the token first and without it when the token is refused", async () => {
      const ws = repo({
        "README.md": "# R\nhttps://github.com/pyck-ai/a https://github.com/pyck-ai/a\n",
      });
      const seen: { url: string; auth: string | undefined }[] = [];
      const out: string[] = [];
      let first = true;
      const fetchStub = async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, auth: init.headers.Authorization });
        if (first) {
          first = false;
          return new Response("{}", { status: 401 });
        }
        return new Response(JSON.stringify({ private: false }), { status: 200 });
      };
      const status = await main({
        argv: ["--only", "public-repo"],
        env: { GITHUB_ACTIONS: "", GITHUB_TOKEN: "t0ken" },
        cwd: ws,
        fetch: fetchStub as unknown as typeof fetch,
        log: (l: string) => out.push(l),
        error: (l: string) => out.push(l),
      });
      expect(status).toBe(0);
      expect(seen.map((s) => s.auth)).toEqual(["Bearer t0ken", undefined]);
      expect(seen[0]?.url).toBe("https://api.github.com/repos/pyck-ai/a");
    });

    it("repoVisibility: public, private, 404 as private, any other status as unknown", async () => {
      const answer =
        (status: number, body: object = {}) =>
        async () =>
          new Response(JSON.stringify(body), { status });
      const ask = (f: unknown) => repoVisibility("x", { fetch: f as typeof fetch });
      expect(await ask(answer(200, { private: false }))).toBe("public");
      expect(await ask(answer(200, { private: true }))).toBe("private");
      expect(await ask(answer(404))).toBe("private");
      expect(await ask(answer(403))).toBe("unknown");
      expect(await ask(answer(500))).toBe("unknown");
    });
  });

  describe("privacy in every file", () => {
    it("reads a README and a page without public: true for private hosts and environment names", async () => {
      const ws = repo({
        "README.md": "# R\nThe host secret-thing.pyck.cloud and pyck-prod-sample.\n",
        "docs/a.md": `${PUB}# A\nSee boss@pyck.cloud.\n`,
      });
      const res = await run(ws);
      expect(res.out).toContain("README.md:2: privacy: secret-thing.pyck.cloud (host under");
      expect(res.out).toContain("README.md:2: privacy: pyck-prod-sample (environment name pattern");
      expect(res.out).toContain(
        "docs/a.md:5: privacy: boss@pyck.cloud (email address at pyck.cloud",
      );
      expect(res.err).toContain(
        "docs-check privacy: 3 finding(s). A public repository names no host",
      );
    });

    it("leaves an allowed host and the text of no other file alone, and takes the allow and deny files", async () => {
      const ws = repo({
        "README.md": "# R\nOpen docs.pyck.cloud, extra.pyck.cloud and widget-secret.\n",
        "allow.txt": "extra.pyck.cloud\n",
        "deny.txt": "widget-secret\n",
      });
      const plain = await run(ws, ["--privacy-allow", "allow.txt"]);
      expect(plain.status).toBe(0);
      const denied = await run(ws, ["--privacy-allow", "allow.txt", "--privacy-deny", "deny.txt"]);
      expect(denied.out).toContain("README.md:2: privacy: widget-secret");
      expect(denied.status).toBe(1);
    });
  });

  describe("when the mode is on", () => {
    const docs = (extra: Record<string, string> = {}) =>
      repo({ "docs/a.md": "---\ntitle: x\n---\n# A\n", ...extra });
    const full = async (ws: string, argv: string[], env: Record<string, string> = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const status = await main({
        argv: ["docs", ...argv],
        env: { GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "pyck-ai/example", ...env },
        cwd: ws,
        lint: () => [],
        fetch: fakeFetch({}) as unknown as typeof fetch,
        log: (l: string) => out.push(l),
        error: (l: string) => err.push(l),
      });
      return { status, out: out.join("\n"), err: err.join("\n") };
    };

    it("--public-repo adds the check to the full run and makes privacy read every file", async () => {
      const ws = docs({ "README.md": "# Readme\nhost secret-thing.pyck.cloud\n" });
      const res = await full(ws, ["--docs-root", "docs", "--public-repo"]);
      expect(res.out).toContain("docs/a.md:1: public-repo: page without `public: true`");
      expect(res.out).toContain("README.md:2: privacy: secret-thing.pyck.cloud");
      expect(res.status).toBe(1);
    });

    it("is off by default, and a private repository is not checked", async () => {
      const ws = docs();
      const off = await full(ws, ["--docs-root", "docs"]);
      expect(off.out).not.toContain("public-repo");
      expect(off.status).toBe(0);
      const input = await full(ws, [], {
        GITHUB_ACTIONS: "true",
        INPUT_PATH: "docs",
        "INPUT_DOCS-ROOT": "docs",
        "INPUT_REPO-VISIBILITY": "private",
      });
      expect(input.out).not.toContain("public-repo");
    });

    it("takes the repo-visibility input, and the event payload when the input is empty", async () => {
      const ws = docs();
      const inputs = { GITHUB_ACTIONS: "true", INPUT_PATH: "docs", "INPUT_DOCS-ROOT": "docs" };
      const byInput = await full(ws, [], { ...inputs, "INPUT_REPO-VISIBILITY": "public" });
      expect(byInput.out).toContain("docs/a.md:1: public-repo:");
      writeFileSync(
        join(ws, "event.json"),
        JSON.stringify({ repository: { visibility: "public" } }),
      );
      const byEvent = await full(ws, [], {
        ...inputs,
        "INPUT_REPO-VISIBILITY": "",
        GITHUB_EVENT_PATH: join(ws, "event.json"),
      });
      expect(byEvent.out).toContain("docs/a.md:1: public-repo:");
      writeFileSync(
        join(ws, "event.json"),
        JSON.stringify({ repository: { visibility: "internal" } }),
      );
      const notPublic = await full(ws, [], {
        ...inputs,
        GITHUB_EVENT_PATH: join(ws, "event.json"),
      });
      expect(notPublic.out).not.toContain("public-repo");
    });

    it("runs even when the docs folder does not exist", async () => {
      const ws = repo({ "README.md": "# R\n<!-- internal -->\nx\n<!-- /internal -->\n" });
      const res = await full(ws, [".", "--docs-root", "nope", "--public-repo"]);
      expect(res.out).toContain("README.md:2: public-repo: internal marker");
      expect(res.out).toContain("docs-check visibility: no docs folder, nothing checked");
      expect(res.status).toBe(1);
    });

    it("rejects an unknown --only value with exit 2", async () => {
      const ws = docs();
      const res = await full(ws, ["--only", "headings"]);
      expect(res.status).toBe(2);
      expect(res.err).toContain('--only takes "public-repo"');
    });
  });
});
