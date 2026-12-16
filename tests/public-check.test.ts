import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../public-check/check.mjs";
import { repoVisibility, scanRepository } from "../public-check/public-repo.mjs";

// public-check: what a public repository may hold, in every text file. Each test builds a small repository in a
// temp folder (not a git checkout, so every file below it is read) and injects `fetch`, so no test touches the
// network. The GitHub API is faked: `repos` maps a repository name to "public", "private" or "error" (the request
// fails).

const root = join(__dirname, "..");
const script = join(root, "public-check", "check.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const ws = mkdtempSync(join(tmpdir(), "public-check-tests-"));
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
    argv: ["--public-repo", ...argv],
    env: { GITHUB_ACTIONS: "", ...env },
    cwd: ws,
    fetch: fakeFetch(repos) as unknown as typeof fetch,
    log: (l: string) => out.push(l),
    error: (l: string) => err.push(l),
  });
  return { status, out: out.join("\n"), err: err.join("\n") };
}

describe("public-check", () => {
  describe("pages below the docs root", () => {
    it("passes when every page says public: true and is no draft", async () => {
      const ws = repo({ "docs/a.md": `${PUB}# A\n`, "docs/sub/b.md": `${PUB}# B\n` });
      const res = await run(ws);
      expect(res.out).toContain("public-check public-repo: 2 pages, no internal page");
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
      expect(res.err).toContain("public-check public-repo: 4 finding(s)");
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

    it("reads the flag errors and the retired access key of the other files", async () => {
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
      expect(res.out).toContain("2 pages");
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
      expect(res.out).toContain("1 pages");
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

  describe("pyck-ai repositories, in every text file", () => {
    const readme = (...urls: string[]) => repo({ "README.md": `# R\n${urls.join("\n")}\n` });

    it("passes a repository the GitHub API shows as public", async () => {
      const ws = readme("See https://github.com/pyck-ai/open-thing/blob/main/x.go.");
      const res = await run(ws, [], { "open-thing": "public" });
      expect(res.status).toBe(0);
    });

    it("fails a private repository and a name the API does not know, with every place it is named", async () => {
      const ws = repo({
        "README.md": "# R\nhttps://github.com/pyck-ai/secret-repo/pull/1\n",
        "docs/a.md": `${PUB}[x](git@github.com:pyck-ai/Secret-Repo.git) and github.com/pyck-ai/gone\n`,
      });
      const res = await run(ws, [], { "secret-repo": "private" });
      expect(res.out).toContain("README.md:2: public-repo: pyck-ai/secret-repo is not public");
      expect(res.out).toContain("docs/a.md:4: public-repo: pyck-ai/secret-repo is not public");
      expect(res.out).toContain("docs/a.md:4: public-repo: pyck-ai/gone is not public");
      expect(res.status).toBe(1);
    });

    it("reads source files, workflows, configuration and comments, and a bare pyck-ai/<name> in prose", async () => {
      const ws = repo({
        "main.ts": "// ported from pyck-ai/secret-lib\nexport {};\n",
        ".github/workflows/ci.yml":
          "jobs:\n  x:\n    steps:\n      - uses: pyck-ai/secret-actions/x@main\n",
        "Taskfile.yaml": "cmds:\n  - git clone git@github.com:pyck-ai/secret-tools.git\n",
        "README.md": "# R\nMore in pyck-ai/secret-docs.\n",
        "image.yaml": "image: ghcr.io/pyck-ai/an-image:1\n",
      });
      const res = await run(ws);
      expect(res.out).toContain("main.ts:1: public-repo: pyck-ai/secret-lib is not public");
      expect(res.out).toContain(
        ".github/workflows/ci.yml:4: public-repo: pyck-ai/secret-actions is not public",
      );
      expect(res.out).toContain("Taskfile.yaml:2: public-repo: pyck-ai/secret-tools is not public");
      expect(res.out).toContain("README.md:2: public-repo: pyck-ai/secret-docs is not public");
      expect(res.out).not.toContain("an-image");
      expect(res.status).toBe(1);
    });

    it("lets a Go module path pass, not a URL to the same repository", async () => {
      const ws = repo({
        "backend/go.mod": "module github.com/pyck-ai/mono/backend/x\n",
        "backend/main.go": 'import "github.com/pyck-ai/mono/backend/sdk"\n',
        "backend/gen.go.tmpl":
          "// Code generated by github.com/pyck-ai/mono/backend/gen. DO NOT EDIT.\n",
        "README.md":
          '# R\n```go\nimport "github.com/pyck-ai/mono/backend/sdk"\n```\n\n```\ngo run github.com/pyck-ai/mono/backend/gen\n```\n\nModule: `github.com/pyck-ai/mono/hack/x`.\n',
        "NOTES.md": "# N\nsee https://github.com/pyck-ai/mono/blob/main/a.go\n",
      });
      const res = await run(ws, [], { mono: "private" });
      expect(res.out.split("\n").filter((l) => l.includes("public-repo:"))).toEqual([
        "NOTES.md:2: public-repo: pyck-ai/mono is not public (the GitHub API finds no public repository of that name; a public repository names no internal resource)",
      ]);
      expect(res.status).toBe(1);
    });

    it("lets a banner module path and an issue id pass in any file, not the other forms", async () => {
      const ws = repo({
        "x/example.bruno.yml":
          "# Generated by github.com/pyck-ai/private/lib/cmd/apigen. DO NOT EDIT.\n",
        "a.yml": "# see pyck-ai/private#12\n# https://github.com/pyck-ai/private/issues/12\n",
        "b.yml":
          "# https://github.com/pyck-ai/private/blob/main/x\n# https://github.com/pyck-ai/private/pull/12\n# pyck-ai/private\n",
      });
      const res = await run(ws, [], { private: "private" });
      const lines = res.out.split("\n").filter((l) => l.includes("public-repo:"));
      expect(lines.map((l) => l.split(" (")[0])).toEqual([
        "b.yml:1: public-repo: pyck-ai/private is not public",
        "b.yml:2: public-repo: pyck-ai/private is not public",
        "b.yml:3: public-repo: pyck-ai/private is not public",
      ]);
      expect(res.status).toBe(1);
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
        { "some-repo": "error", me: "error" },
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
        argv: ["--public-repo"],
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

  describe("allow-file", () => {
    const files = {
      "docker-bake.hcl": 'source = "https://github.com/pyck-ai/example-mono"\n',
      "other.txt": "see pyck-ai/example-mono\n",
    };

    it("exempts the reference in the named file only, and the allow file may lie outside the tree", async () => {
      const ws = repo({
        "tree/docker-bake.hcl": files["docker-bake.hcl"],
        "allow.txt":
          "# reason: OCI label, temporary\n\ndocker-bake.hcl pyck-ai/example-mono # why\n",
      });
      const res = await run(ws, ["tree", "--allow-file", "allow.txt"]);
      expect(res.out).not.toContain("public-repo: pyck-ai/example-mono");
      expect(res.status).toBe(0);
    });

    it("fails the same reference in another file", async () => {
      const ws = repo({ ...files, "allow.txt": "docker-bake.hcl pyck-ai/example-mono\n" });
      const res = await run(ws, ["--allow-file", "allow.txt"]);
      expect(res.out).toContain("other.txt:1: public-repo: pyck-ai/example-mono is not public");
      expect(res.out).not.toContain("docker-bake.hcl:1");
      expect(res.status).toBe(1);
    });

    it("fails an entry that matched nothing, as allow-unused", async () => {
      const ws = repo({
        "README.md": "# R\n",
        "allow.txt": "# c\nREADME.md pyck-ai/example-mono\n",
      });
      const res = await run(ws, ["--allow-file", "allow.txt", "--json"]);
      const doc = JSON.parse(res.out);
      expect(doc.checks[0].findings).toEqual([
        expect.objectContaining({ file: "allow.txt", line: 2, rule: "allow-unused" }),
      ]);
      expect(res.status).toBe(1);
    });

    it("does not allow a privacy finding in an allowed file", async () => {
      const ws = repo({
        "docker-bake.hcl":
          'source = "https://github.com/pyck-ai/example-mono"\nhost = "secret.pyck.cloud"\n',
        "allow.txt": "docker-bake.hcl pyck-ai/example-mono\ndocker-bake.hcl secret.pyck.cloud\n",
      });
      await expect(run(ws, ["--allow-file", "allow.txt"])).resolves.toMatchObject({ status: 2 });
      const ok = repo({
        "docker-bake.hcl":
          'source = "https://github.com/pyck-ai/example-mono"\nhost = "secret.pyck.cloud"\n',
        "allow.txt": "docker-bake.hcl pyck-ai/example-mono\n",
      });
      const res = await run(ok, ["--allow-file", "allow.txt"]);
      expect(res.out).toContain("docker-bake.hcl:2: privacy: secret.pyck.cloud");
      expect(res.out).not.toContain("public-repo: pyck-ai/example-mono is not public");
      expect(res.status).toBe(1);
    });

    it("reads an allow file in the tree for privacy, and skips it only for repository names", async () => {
      const ws = repo({
        "docker-bake.hcl": 'source = "https://github.com/pyck-ai/example-mono"\n',
        "allow.txt": "# for the host secret.pyck.cloud\ndocker-bake.hcl pyck-ai/example-mono\n",
      });
      const res = await run(ws, ["--allow-file", "allow.txt"]);
      expect(res.out).toContain("allow.txt:1: privacy: secret.pyck.cloud");
      expect(res.out).not.toContain("public-repo: pyck-ai/example-mono is not public");
      expect(res.status).toBe(1);
    });

    it("exits 2 for a missing allow file", async () => {
      const res = await run(repo({ "README.md": "# R\n" }), ["--allow-file", "nope.txt"]);
      expect(res.err).toContain('allow-file "nope.txt" is not a file');
      expect(res.status).toBe(2);
    });
  });

  describe("privacy in every text file", () => {
    it("reads a README, a page without public: true and source files for private hosts and environment names", async () => {
      const ws = repo({
        "README.md": "# R\nThe host secret-thing.pyck.cloud and pyck-prod-sample.\n",
        "docs/a.md": `${PUB}# A\nSee boss@pyck.cloud.\n`,
        "deploy/values.yaml":
          "host: example-box.pyck.dev\ncluster: eu-example\nnode: box.tail1.ts.net\n",
      });
      const res = await run(ws);
      expect(res.out).toContain("README.md:2: privacy: secret-thing.pyck.cloud (host under");
      expect(res.out).toContain("README.md:2: privacy: pyck-prod-sample (environment name pattern");
      expect(res.out).toContain(
        "docs/a.md:5: privacy: boss@pyck.cloud (email address at pyck.cloud",
      );
      expect(res.out).toContain(
        "deploy/values.yaml:1: privacy: example-box.pyck.dev (host under pyck.dev",
      );
      expect(res.out).toContain(
        "deploy/values.yaml:2: privacy: eu-example (cluster or region name",
      );
      expect(res.out).toContain(
        "deploy/values.yaml:3: privacy: box.tail1.ts.net (host on a tailnet",
      );
      expect(res.err).toContain(
        "public-check privacy: 6 finding(s). A public repository names no host",
      );
    });

    it("leaves an allowed host alone, and takes the allow and deny files", async () => {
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

    it("does not read binary files or symlinks", async () => {
      const ws = repo({ "README.md": "# R\n" });
      writeFileSync(
        join(ws, "blob.bin"),
        Buffer.from([0, 1, 2, 0x65, 0x75, 0x2d, 0x70, 0x72, 0x6f, 0x64]),
      );
      symlinkSync(join(ws, "README.md"), join(ws, "link.txt"));
      const res = await run(ws);
      expect(res.status).toBe(0);
      expect(res.out).toContain("in 1 files");
    });
  });

  describe("files below the docs root that no public page links to", () => {
    it("fails on an unreferenced Taskfile and a picture used only by an internal page or block", async () => {
      const ws = repo({
        "docs/a.md": `${PUB}![ok](img/ok.png)\n`,
        "docs/b.md": "# internal\n\n![y](img/b.png)\n",
        "docs/internal/adr/Taskfile.yaml": "tasks: {}\n",
        "docs/img/ok.png": "png",
        "docs/img/b.png": "png",
        "outside/x.png": "png",
      });
      const res = await run(ws);
      expect(res.out).toContain(
        "docs/internal/adr/Taskfile.yaml:1: docs-files: file that is not Markdown and that no public page links to",
      );
      expect(res.out).toContain("docs/img/b.png:1: docs-files:");
      expect(res.out).not.toContain("ok.png");
      expect(res.out).not.toContain("outside");
      expect(res.err).toContain(
        "public-check docs-files: 2 file(s) below docs/ that docs-strip would delete",
      );
    });

    it("passes when the docs folder is missing, and lets --public-skip drop a prefix", async () => {
      const ws = repo({ "README.md": "# R\n", "docs/legacy/data.csv": "a,b\n" });
      expect((await run(ws, ["--docs-root", "nope"])).out).not.toContain("docs-files");
      const res = await run(ws, ["--public-skip", "docs/legacy"]);
      expect(res.out).toContain("public-check docs-files: every file below docs/");
    });
  });

  describe("when the mode is on", () => {
    const docs = (extra: Record<string, string> = {}) =>
      repo({ "docs/a.md": "---\ntitle: x\n---\n# A\n", ...extra });
    const full = async (ws: string, argv: string[], env: Record<string, string> = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const status = await main({
        argv,
        env: { GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "pyck-ai/example", ...env },
        cwd: ws,
        fetch: fakeFetch({}) as unknown as typeof fetch,
        log: (l: string) => out.push(l),
        error: (l: string) => err.push(l),
      });
      return { status, out: out.join("\n"), err: err.join("\n") };
    };

    it("is off by default, and a private repository is not checked", async () => {
      const ws = docs();
      const off = await full(ws, []);
      expect(off.out).toBe("public-check: not a public repository, nothing checked");
      expect(off.status).toBe(0);
      const input = await full(ws, [], {
        GITHUB_ACTIONS: "true",
        "INPUT_REPO-VISIBILITY": "private",
      });
      expect(input.out).toContain("nothing checked");
      const json = await full(ws, ["--json"]);
      expect(JSON.parse(json.out)).toMatchObject({ public: false, skipped: [] });
    });

    it("takes the repo-visibility input, and the event payload when the input is empty", async () => {
      const ws = docs();
      const inputs = { GITHUB_ACTIONS: "true", INPUT_PATH: ".", "INPUT_DOCS-ROOT": "docs" };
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
      expect(notPublic.out).toContain("nothing checked");
    });

    it("checks a tree passed by path, and a mirror tree names no repository as itself", async () => {
      const ws = repo({
        "tree/README.md": "# R\nhttps://github.com/pyck-ai/example\n",
      });
      const res = await full(ws, ["tree", "--public-repo"]);
      // The job runs in pyck-ai/example (GITHUB_REPOSITORY), but the tree is a copy: it does not count as public.
      expect(res.out).toContain("README.md:2: public-repo: pyck-ai/example is not public");
      const named = await full(ws, ["tree", "--public-repo", "--repo", "pyck-ai/example"]);
      expect(named.status).toBe(0);
    });

    it("runs even when the docs folder does not exist", async () => {
      const ws = repo({ "README.md": "# R\n<!-- internal -->\nx\n<!-- /internal -->\n" });
      const res = await full(ws, [".", "--docs-root", "nope", "--public-repo"]);
      expect(res.out).toContain("README.md:2: public-repo: internal marker");
      expect(res.status).toBe(1);
    });

    it("exits 2 for a bad path, an unknown option and a missing allow file", async () => {
      const ws = docs();
      expect((await full(ws, ["nope", "--public-repo"])).err).toContain("not a directory: nope");
      expect((await full(ws, ["--bogus"])).err).toContain("public-check: unknown option --bogus");
      const res = await full(ws, ["--public-repo", "--privacy-allow", "nope.txt"]);
      expect(res.err).toContain('privacy-allow file "nope.txt" is not a file');
      expect(res.status).toBe(2);
    });
  });

  describe("--json", () => {
    it("prints one machine-readable document and the same exit status", async () => {
      const ws = repo({
        "README.md": "# R\nhost secret.pyck.cloud\n",
        "docs/a.md": "# internal\n",
      });
      const res = await run(ws, ["--json"]);
      const doc = JSON.parse(res.out);
      expect(res.status).toBe(1);
      expect(doc).toMatchObject({ public: true, files: 2, findings: 2 });
      expect(doc.checks.map((c: { name: string }) => c.name)).toEqual([
        "public-repo",
        "privacy",
        "docs-files",
      ]);
      expect(doc.checks[0].findings[0]).toEqual({
        file: "docs/a.md",
        line: 1,
        rule: "page-flag",
        message: expect.stringContaining("page without `public: true`"),
      });
      expect(res.err).toBe("");
    });

    it("reports a clean tree and a repository that is not public the same way", async () => {
      const ws = repo({ "README.md": "# R\n" });
      const clean = JSON.parse((await run(ws, ["--json"])).out);
      expect(clean).toMatchObject({ public: true, findings: 0 });
      const off = JSON.parse((await run(ws, ["--json"], {}, { "INPUT_REPO-VISIBILITY": "" })).out);
      expect(off.findings).toBe(0);
    });
  });

  describe("files read", () => {
    it("reads a tree in a folder that the enclosing git work tree ignores", async () => {
      const ws = repo({
        ".gitignore": "mirror/\n",
        "mirror/README.md": "# R\nhost secret.pyck.cloud\n",
      });
      expect(spawnSync("git", ["init", "-q"], { cwd: ws }).status).toBe(0);
      const res = await run(ws, ["mirror"]);
      expect(res.out).toContain("README.md:2: privacy: secret.pyck.cloud");
      expect(res.status).toBe(1);
    });

    it("exits 2 when no text file was read", async () => {
      const res = await run(repo({}));
      expect(res.status).toBe(2);
      expect(res.err).toContain("no text file to read");
      const skipped = await run(repo({ "a.md": "# A\n" }), ["--public-skip", "a.md"]);
      expect(skipped.status).toBe(2);
    });

    it("names the skipped files before the exit 2 of a tree with nothing to read", async () => {
      const res = await run(repo({ "blob.bin": "a\0b" }));
      expect(res.status).toBe(2);
      expect(res.out).toContain("public-check: blob.bin not read: binary file");
      expect(res.err).toContain("no text file to read");
    });

    it("names each file that is not read for its size or content, and does not fail for it", async () => {
      const ws = repo({
        "README.md": "# R\n",
        "blob.bin": "a\0b",
        "big.txt": "x".repeat(5 * 1024 * 1024 + 1),
      });
      const res = await run(ws);
      expect(res.out).toContain("public-check: big.txt not read: larger than 5 MiB");
      expect(res.out).toContain("public-check: blob.bin not read: binary file");
      expect(res.status).toBe(0);
      const json = JSON.parse((await run(ws, ["--json"])).out);
      expect(json.skipped.map((s: { file: string }) => s.file)).toEqual(["big.txt", "blob.bin"]);
    });

    it("reads an internal marker after an inline code span that starts with three backticks", async () => {
      const ws = repo({
        "docs/a.md": `${PUB}\`\`\`kubectl get pods\`\`\` lists the pods.\n<!-- internal -->\nx\n<!-- /internal -->\n`,
      });
      const res = await run(ws);
      expect(res.out).toContain("docs/a.md:5: public-repo: internal marker");
      expect(res.out).toContain("docs/a.md:7: public-repo: internal marker");
      expect(res.status).toBe(1);
    });
  });

  describe("scanRepository", () => {
    it("is callable on any directory, with no output, for a central sweep", async () => {
      const ws = repo({ "README.md": "# R\nhttps://github.com/pyck-ai/gone\n" });
      const res = await scanRepository({
        cwd: ws,
        docsRoot: join(ws, "docs"),
        fetch: fakeFetch({}) as unknown as typeof fetch,
        allow: { hosts: new Set(), emails: new Set(), names: new Set() },
      });
      expect(res.files).toBe(1);
      expect(res.checks.map((c) => [c.name, c.findings.length])).toEqual([
        ["public-repo", 1],
        ["privacy", 0],
      ]);
    });
  });

  it("runs as a script and exits 1 with findings, 0 when the repository is not public", () => {
    const ws = repo({ "README.md": "# R\nhost secret.pyck.cloud\n" });
    const env = { ...process.env, GITHUB_ACTIONS: "", GITHUB_EVENT_PATH: "" };
    const bad = spawnSync("node", [script, ws, "--public-repo"], { encoding: "utf8", env });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("README.md:2: privacy: secret.pyck.cloud");
    const off = spawnSync("node", [script, ws], { encoding: "utf8", env });
    expect(off.status).toBe(0);
  });
});
