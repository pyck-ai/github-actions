import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildVariables,
  classifyResponse,
  main,
  parseNameStatus,
  readInputs,
  readStaged,
  run,
} from "../signed-commit/commit.mjs";

// The module takes git, fetch, the log and sleep as arguments, so
// these tests run without git, a network or a wait. The child-process test at the end
// runs the real entry point against a temp repository to cover `execGit`.

const STALE_MESSAGE = 'Expected branch to point to "abc" but it did not.  Pull and try again.';
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const inputs = {
  token: "secret-token",
  branch: "main",
  message: "deploy: tag images\n\nbody line",
  repository: "acme/deployment",
  graphqlUrl: "https://example.test/graphql",
};

const okBody = (oid = "new1") =>
  JSON.stringify({ data: { createCommitOnBranch: { commit: { oid, url: `https://c/${oid}` } } } });
const errBody = (message: string) => JSON.stringify({ errors: [{ message }] });

type Staged = { status: string; path: string; content?: string }[];

/** A fake git: `staged` is the index, HEAD is `head0`. */
function fakeGit(staged: Staged) {
  const calls: string[][] = [];
  const git = (args: string[]): Buffer => {
    calls.push(args);
    if (args[0] === "diff") {
      const out = staged.flatMap((s) => [s.status, s.path]).join("\0");
      return Buffer.from(staged.length ? `${out}\0` : "");
    }
    if (args[0] === "show") {
      const path = (args[1] ?? "").slice(1);
      return Buffer.from(staged.find((s) => s.path === path)?.content ?? "", "latin1");
    }
    if (args[0] === "rev-parse") return Buffer.from("head0\n");
    return Buffer.alloc(0);
  };
  return { git, calls };
}

type Payload = {
  variables: {
    input: {
      expectedHeadOid: string;
      fileChanges: { additions: { path: string; contents: string }[] };
    };
  };
};

type Reply = { status: number; body: string; headers?: Record<string, string> };
type Init = { body: string; signal?: AbortSignal };
type Responder = (init: Init) => Reply | Promise<Reply>;

/** A request that is never answered: only the signal that reaches fetch ends it. */
const hang: Responder = ({ signal }) =>
  new Promise((_, reject) => {
    if (!signal) return reject(new Error("no signal reached fetch"));
    signal.addEventListener("abort", () => reject(signal.reason));
  });

function fakeFetch(responses: Responder[] | Reply[]) {
  const requests: { url: string; headers: Record<string, string>; payload: Payload }[] = [];
  const fetch = (async (url: string, init: Init & { headers: Record<string, string> }) => {
    requests.push({ url, headers: init.headers, payload: JSON.parse(init.body) });
    const next = responses[Math.min(requests.length - 1, responses.length - 1)];
    const r = typeof next === "function" ? await next(init) : next;
    return {
      ok: r!.status >= 200 && r!.status < 300,
      status: r!.status,
      headers: { get: (name: string) => r!.headers?.[name.toLowerCase()] ?? null },
      text: async () => r!.body,
    };
  }) as unknown as typeof globalThis.fetch;
  return { fetch, requests };
}

const one: Staged = [{ status: "M", path: "app/values.yaml", content: "tag: 1\n" }];

describe("parseNameStatus", () => {
  it("splits additions, modifications and deletions", () => {
    expect(parseNameStatus("A\0a.txt\0M\0b/c.txt\0D\0gone.txt\0T\0link\0")).toEqual({
      added: ["a.txt", "b/c.txt", "link"],
      deleted: ["gone.txt"],
    });
  });

  it("keeps paths with spaces and non-ASCII characters whole", () => {
    expect(parseNameStatus(Buffer.from("A\0my dir/a file.txt\0D\0ünï code.txt\0"))).toEqual({
      added: ["my dir/a file.txt"],
      deleted: ["ünï code.txt"],
    });
  });

  it("returns nothing for empty output", () => {
    expect(parseNameStatus("")).toEqual({ added: [], deleted: [] });
  });

  it("rejects output whose fields do not pair up", () => {
    expect(() => parseNameStatus("A\0")).toThrow("do not pair up");
  });
});

describe("readStaged", () => {
  it("reads contents from the index as base64, binary included", () => {
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x0a]);
    const git = (args: string[]) =>
      args[0] === "diff" ? Buffer.from("A\0bin.dat\0D\0old.txt\0") : binary;
    expect(readStaged(git)).toEqual({
      additions: [{ path: "bin.dat", contents: binary.toString("base64") }],
      deletions: [{ path: "old.txt" }],
    });
  });

  it("asks git for the index, not the working tree", () => {
    const { git, calls } = fakeGit(one);
    readStaged(git);
    expect(calls).toEqual([
      ["diff", "--cached", "--no-renames", "--name-status", "-z"],
      ["show", ":app/values.yaml"],
    ]);
  });
});

describe("buildVariables", () => {
  const changes = { additions: [{ path: "a", contents: "QQ==" }], deletions: [{ path: "b" }] };
  const base = { repository: "o/r", branch: "main", expectedHeadOid: "h", changes };

  it("splits the message into headline and body", () => {
    const v = buildVariables({ ...base, message: "headline\n\nbody 1\nbody 2\n" });
    expect(v.input.message).toEqual({ headline: "headline", body: "body 1\nbody 2" });
  });

  it("leaves the body empty for a one-line message", () => {
    expect(buildVariables({ ...base, message: "only" }).input.message).toEqual({
      headline: "only",
      body: "",
    });
  });

  it("handles CRLF line endings", () => {
    const v = buildVariables({ ...base, message: "head\r\n\r\nbody" });
    expect(v.input.message).toEqual({ headline: "head", body: "body" });
  });

  it("targets the repository and branch on the expected head, with no author or signature", () => {
    const v = buildVariables({ ...base, message: "m" });
    expect(v).toEqual({
      input: {
        branch: { repositoryNameWithOwner: "o/r", branchName: "main" },
        message: { headline: "m", body: "" },
        expectedHeadOid: "h",
        fileChanges: changes,
      },
    });
  });
});

describe("classifyResponse", () => {
  it("returns the commit on success", () => {
    expect(classifyResponse(okBody("abc"))).toEqual({
      kind: "ok",
      oid: "abc",
      url: "https://c/abc",
    });
  });

  it("recognises the stale-head error", () => {
    expect(classifyResponse(errBody(STALE_MESSAGE))).toEqual({
      kind: "stale",
      message: STALE_MESSAGE,
    });
  });

  it("recognises the stale-head error among several errors", () => {
    const body = JSON.stringify({ errors: [{ message: "first" }, { message: STALE_MESSAGE }] });
    expect(classifyResponse(body).kind).toBe("stale");
  });

  it("treats any other GraphQL error as a plain failure", () => {
    expect(classifyResponse(errBody("Resource not accessible by integration"))).toEqual({
      kind: "error",
      message: "createCommitOnBranch failed: Resource not accessible by integration",
    });
  });

  it("fails on a body that is not JSON or has no commit", () => {
    expect(classifyResponse("<html>").kind).toBe("error");
    expect(classifyResponse("{}").kind).toBe("error");
  });

  it("truncates a long error", () => {
    const r = classifyResponse(errBody("x".repeat(5000)));
    expect(r.kind).toBe("error");
    expect((r as { message: string }).message.length).toBeLessThan(2100);
  });
});

describe("readInputs", () => {
  const env = {
    INPUT_TOKEN: "t",
    INPUT_BRANCH: "main",
    INPUT_MESSAGE: "m",
    GITHUB_REPOSITORY: "o/r",
  };

  it("applies the defaults", () => {
    expect(readInputs(env)).toEqual({
      token: "t",
      branch: "main",
      message: "m",
      repository: "o/r",
      graphqlUrl: "https://api.github.com/graphql",
    });
  });

  it("prefers the inputs over the runner's environment", () => {
    const i = readInputs({
      ...env,
      INPUT_REPOSITORY: "a/b",
      "INPUT_GRAPHQL-URL": "https://x/graphql",
      GITHUB_GRAPHQL_URL: "https://ignored",
    });
    expect(i).toMatchObject({
      repository: "a/b",
      graphqlUrl: "https://x/graphql",
    });
  });

  it("uses GITHUB_GRAPHQL_URL when the input is empty", () => {
    expect(readInputs({ ...env, GITHUB_GRAPHQL_URL: "https://ghes/api/graphql" }).graphqlUrl).toBe(
      "https://ghes/api/graphql",
    );
  });

  it.each([
    [{ INPUT_TOKEN: "" }, "token"],
    [{ INPUT_BRANCH: "" }, "branch"],
    [{ INPUT_MESSAGE: "\nbody only" }, "message"],
    [{ INPUT_REPOSITORY: "noslash" }, "repository"],
  ])("rejects %j", (override, name) => {
    expect(() => readInputs({ ...env, ...override })).toThrow(name);
  });
});

describe("run", () => {
  /** `responses` are answered in order; the last one repeats. A responder may throw. */
  function setup(opts: { staged?: Staged; responses: Responder[] | Reply[] }) {
    const g = fakeGit(opts.staged ?? one);
    const f = fakeFetch(opts.responses);
    const logs: string[] = [];
    const sleeps: number[] = [];
    const go = () =>
      run({
        inputs,
        git: g.git,
        fetch: f.fetch,
        log: (line) => logs.push(line),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
    return { go, g, f, logs, sleeps };
  }

  const stale = { status: 200, body: errBody(STALE_MESSAGE) };
  const ok = { status: 200, body: okBody("new1") };

  it("commits the staged changes on top of HEAD", async () => {
    const s = setup({ responses: [ok] });
    const r = await s.go();
    expect(r.error).toBeUndefined();
    expect(r.outputs).toEqual({
      sha: "new1",
      url: "https://c/new1",
      committed: true,
      stale: false,
    });
    expect(s.f.requests).toHaveLength(1);
    const req = s.f.requests[0]!;
    expect(req.url).toBe("https://example.test/graphql");
    expect(req.headers["Authorization"]).toBe("Bearer secret-token");
    expect(req.payload.variables.input.expectedHeadOid).toBe("head0");
    expect(req.payload.variables.input.fileChanges.additions).toEqual([
      { path: "app/values.yaml", contents: Buffer.from("tag: 1\n").toString("base64") },
    ]);
    expect(s.logs.join("\n")).toContain("https://c/new1");
    expect(s.logs.join("\n")).not.toContain("secret-token");
  });

  it("sends nothing and reports committed=false when nothing is staged", async () => {
    const s = setup({ staged: [], responses: [ok] });
    const r = await s.go();
    expect(r.error).toBeUndefined();
    expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: false });
    expect(s.f.requests).toHaveLength(0);
    expect(s.logs).toContain("nothing staged");
  });

  it("fails with stale=true when the branch moved, after a single request", async () => {
    const s = setup({ responses: [stale] });
    const r = await s.go();
    expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: true });
    expect(r.error).toContain("branch main moved since the checkout");
    expect(r.error).toContain("no longer points to head0");
    expect(r.error).toContain("rerun the job");
    expect(s.f.requests).toHaveLength(1);
    expect(s.g.calls.some((c) => c[0] === "fetch" || c[0] === "reset")).toBe(false);
  });

  it("fails with stale=false on another GraphQL error", async () => {
    const s = setup({
      responses: [{ status: 200, body: errBody("Resource not accessible by integration") }],
    });
    const r = await s.go();
    expect(r.outputs).toMatchObject({ committed: false, stale: false });
    expect(r.error).toContain("Resource not accessible by integration");
    expect(s.f.requests).toHaveLength(1);
  });

  it("fails with a truncated body on an HTTP error", async () => {
    const s = setup({ responses: [{ status: 502, body: "x".repeat(5000) }] });
    const r = await s.go();
    expect(r.outputs.stale).toBe(false);
    expect(r.error).toMatch(/^HTTP 502: x+\.\.\. \(after 3 attempts\)\. /);
    expect(r.error!.length).toBeLessThan(2400);
  });

  it("reports a failing fetch as a failed request, not a crash", async () => {
    const s = setup({
      responses: [
        () => {
          throw new Error("connect ECONNREFUSED");
        },
      ],
    });
    const r = await s.go();
    expect(r.error).toContain("request failed: connect ECONNREFUSED");
    expect(r.error).toContain("after 3 attempts");
  });

  describe("retry", () => {
    const retrying = (responses: (Reply | Responder)[]) =>
      setup({ responses: responses as Reply[] });

    const timeout: Responder = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };

    it("commits after a request timeout, with a 30 s limit per attempt", async () => {
      const limit = vi.spyOn(AbortSignal, "timeout");
      const s = retrying([timeout, ok]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(r.outputs).toMatchObject({ sha: "new1", committed: true, stale: false });
      expect(limit.mock.calls).toEqual([[30_000], [30_000]]);
      expect(s.sleeps).toEqual([2000]);
      expect(s.logs).toContain("attempt 1 of 3 failed (timeout after 30 s); retrying in 2 s");
      expect(s.logs.join("\n")).not.toContain("secret-token");
    });

    it("retries a timeout while the response body is read, and logs the HTTP status", async () => {
      const s = retrying([
        {
          status: 200,
          headers: { server: "github.com", "x-github-request-id": "C0DE:1F:2A" },
          get body(): string {
            throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
          },
        },
        ok,
      ]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(s.f.requests).toHaveLength(2);
      expect(s.logs).toContainEqual(
        expect.stringMatching(
          /^request: attempt=1 status=timeout http=200 duration=\d+\.\ds server=github\.com x-github-request-id=C0DE:1F:2A$/,
        ),
      );
    });

    it("logs one line per attempt: a 499, a hung request and a success", async () => {
      const after = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => after(20));
      const headers = { server: "github.com", "x-github-request-id": "C0DE:1F:2A" };
      const s = retrying([{ status: 499, body: "" }, hang, { ...ok, headers }]);
      const r = await s.go();
      expect(r.outputs.committed).toBe(true);
      expect(
        s.logs
          .filter((l) => l.startsWith("request: "))
          .map((l) => l.replace(/duration=\d+\.\ds/, "duration=N")),
      ).toEqual([
        "request: attempt=1 status=499 duration=N server=- x-github-request-id=-",
        "request: attempt=2 status=timeout duration=N server=- x-github-request-id=-",
        "request: attempt=3 status=200 duration=N server=github.com x-github-request-id=C0DE:1F:2A",
      ]);
      // The hung attempt lasts about 20 ms, so a duration in seconds stays below 1.
      const hung = s.logs.find((l) => l.startsWith("request: attempt=2 "))!;
      expect(Number(/duration=(\d+\.\d)s/.exec(hung)![1])).toBeLessThan(1);
      expect(s.logs.join("\n")).not.toContain("secret-token");
    });

    it("keeps a header value from starting a log line or a workflow command", async () => {
      const headers = {
        server: "a\r\n::error::b",
        "x-github-request-id": `##[error]${"c".repeat(200)}`,
      };
      const s = retrying([{ ...ok, headers }]);
      await s.go();
      const line = s.logs.find((l) => l.startsWith("request: "))!;
      expect(line).not.toMatch(/[\r\n]|##\[/);
      expect(line).toContain("server=a??::error::b ");
      // 85 characters around the second value, which is cut to 100.
      expect(line.length).toBeLessThanOrEqual(185);
    });

    it("commits after a 499 and then a timeout", async () => {
      const s = retrying([{ status: 499, body: "" }, timeout, ok]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(r.outputs).toMatchObject({ sha: "new1", committed: true, stale: false });
      expect(s.f.requests.map((q) => q.payload.variables.input.expectedHeadOid)).toEqual([
        "head0",
        "head0",
        "head0",
      ]);
      expect(s.sleeps).toEqual([2000, 4000]);
    });

    it("gives up after three timeouts", async () => {
      const s = retrying([timeout]);
      const r = await s.go();
      expect(r.error).toContain(
        "request failed: The operation was aborted due to timeout (after 3 attempts).",
      );
      expect(r.error).toContain("may have landed");
      expect(r.error).toContain("Rerun the job");
      expect(r.error).not.toContain("secret-token");
      expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: false });
      expect(s.f.requests).toHaveLength(3);
      expect(s.sleeps).toEqual([2000, 4000]);
      expect(s.logs.join("\n")).not.toContain("secret-token");
    });

    it("reports stale after a timeout as possibly landed", async () => {
      const s = retrying([timeout, stale]);
      const r = await s.go();
      expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: true });
      expect(r.error).toContain("attempt 1 failed (timeout after 30 s)");
      expect(r.error).toContain("may have landed");
      expect(r.error).toContain("Rerun the job");
      expect(r.error).not.toContain("secret-token");
      expect(s.f.requests).toHaveLength(2);
    });

    it.each([499, 500, 502, 503, 504])(
      "commits after a %i, with the same head, one log line and a 2 s wait",
      async (status) => {
        const s = retrying([{ status, body: "" }, ok]);
        const r = await s.go();
        expect(r.error).toBeUndefined();
        expect(r.outputs).toMatchObject({ sha: "new1", committed: true, stale: false });
        expect(s.f.requests).toHaveLength(2);
        expect(s.f.requests.map((q) => q.payload.variables.input.expectedHeadOid)).toEqual([
          "head0",
          "head0",
        ]);
        expect(s.sleeps).toEqual([2000]);
        expect(
          s.logs.filter((l) => l.includes(`attempt 1 of 3 failed (HTTP ${status})`)),
        ).toHaveLength(1);
      },
    );

    it.each([400, 401, 403, 404, 422, 429])(
      "does not retry a %i: one request, no wait",
      async (status) => {
        const s = retrying([{ status, body: "refused" }]);
        const r = await s.go();
        expect(r.error).toBe(`HTTP ${status}: refused`);
        expect(s.f.requests).toHaveLength(1);
        expect(s.sleeps).toEqual([]);
      },
    );

    it("backs off exponentially and gives up after three 502s", async () => {
      const s = retrying([{ status: 502, body: "bad gateway" }]);
      const r = await s.go();
      expect(r.error).toContain("HTTP 502: bad gateway (after 3 attempts).");
      expect(r.error).toContain("Rerun the job");
      expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: false });
      expect(s.f.requests).toHaveLength(3);
      expect(s.sleeps).toEqual([2000, 4000]);
      expect(s.logs.filter((l) => l.startsWith("attempt "))).toHaveLength(2);
    });

    it("waits the retry-after seconds when they exceed the backoff", async () => {
      const s = retrying([
        { status: 503, body: "", headers: { "retry-after": "7" } },
        { status: 502, body: "", headers: { "retry-after": "5" } },
        ok,
      ]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(s.sleeps).toEqual([7000, 5000]);
      expect(s.logs).toContain("attempt 1 of 3 failed (HTTP 503); retrying in 7 s");
    });

    it("never waits less than the backoff, even for retry-after: 0", async () => {
      const s = retrying([
        { status: 503, body: "", headers: { "retry-after": "0" } },
        { status: 502, body: "", headers: { "retry-after": "1" } },
        ok,
      ]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(s.sleeps).toEqual([2000, 4000]);
    });

    it("keeps the earlier attempts in the error when a non-transient failure ends the run", async () => {
      const s = retrying([
        { status: 502, body: "" },
        { status: 401, body: "bad credentials" },
      ]);
      const r = await s.go();
      expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: false });
      expect(r.error).toContain("attempt 1 failed (HTTP 502)");
      expect(r.error).toContain("HTTP 401: bad credentials");
      expect(r.error).toContain("An earlier attempt may have landed");
      expect(r.error).toContain("Rerun the job");
      expect(s.f.requests).toHaveLength(2);
    });

    it("caps the retry-after at 60 s and ignores one that is not a number of seconds", async () => {
      const s = retrying([
        { status: 503, body: "", headers: { "retry-after": "3600" } },
        { status: 503, body: "", headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } },
        ok,
      ]);
      await s.go();
      expect(s.sleeps).toEqual([60_000, 4000]);
    });

    it("does not retry a GraphQL error", async () => {
      const s = retrying([{ status: 200, body: errBody("Resource not accessible") }]);
      await s.go();
      expect(s.f.requests).toHaveLength(1);
    });

    it("does not retry a stale head", async () => {
      const s = retrying([stale]);
      const r = await s.go();
      expect(r.outputs.stale).toBe(true);
      expect(r.error).toContain("branch main moved since the checkout");
      expect(s.f.requests).toHaveLength(1);
      expect(s.sleeps).toEqual([]);
    });

    it("reports stale after a transient error as possibly landed, never as success", async () => {
      const s = retrying([{ status: 499, body: "" }, stale]);
      const r = await s.go();
      expect(r.outputs).toEqual({ sha: "", url: "", committed: false, stale: true });
      expect(r.error).toContain("stale after a transient error");
      expect(r.error).toContain("attempt 1 failed (HTTP 499)");
      expect(r.error).toContain("may have landed");
      expect(r.error).toContain("Rerun the job");
      expect(r.error).toContain("finds nothing staged");
      expect(s.f.requests).toHaveLength(2);
    });

    it("names every failed attempt when the head is stale after two transients", async () => {
      const s = retrying([{ status: 499, body: "" }, { status: 502, body: "" }, stale]);
      const r = await s.go();
      expect(r.outputs.stale).toBe(true);
      expect(r.error).toContain("attempt 1 failed (HTTP 499), attempt 2 failed (HTTP 502)");
      expect(s.f.requests).toHaveLength(3);
      expect(s.sleeps).toEqual([2000, 4000]);
    });

    it("retries a network error", async () => {
      const s = retrying([
        () => {
          throw new TypeError("fetch failed");
        },
        ok,
      ]);
      const r = await s.go();
      expect(r.error).toBeUndefined();
      expect(r.outputs.committed).toBe(true);
      expect(s.f.requests).toHaveLength(2);
      expect(s.sleeps).toEqual([2000]);
      expect(s.logs).toContainEqual(
        expect.stringMatching(
          /^request: attempt=1 status=network-error duration=\d+\.\ds server=- x-github-request-id=-$/,
        ),
      );
    });
  });

  it("fails when git cannot read the index", async () => {
    const r = await run({
      inputs,
      git: () => {
        throw new Error("not a git repository");
      },
      fetch: fakeFetch([ok]).fetch,
      log: () => {},
    });
    expect(r.error).toContain("could not read the staged changes: not a git repository");
  });
});

describe("main", () => {
  it("writes the outputs and returns 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signed-commit-tests-"));
    dirs.push(dir);
    const out = join(dir, "output");
    writeFileSync(out, "");
    const g = fakeGit(one);
    const code = await main(
      {
        INPUT_TOKEN: "t",
        INPUT_BRANCH: "main",
        INPUT_MESSAGE: "m",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_OUTPUT: out,
      },
      {
        git: g.git,
        fetch: fakeFetch([{ status: 200, body: okBody("new1") }]).fetch,
        log: () => {},
      },
    );
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(
      "sha=new1\nurl=https://c/new1\ncommitted=true\nstale=false\n",
    );
  });

  it("writes stale=true and returns 1 when the branch moved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signed-commit-tests-"));
    dirs.push(dir);
    const out = join(dir, "output");
    const lines: string[] = [];
    const code = await main(
      {
        INPUT_TOKEN: "t",
        INPUT_BRANCH: "main",
        INPUT_MESSAGE: "m",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_OUTPUT: out,
      },
      {
        git: fakeGit(one).git,
        fetch: fakeFetch([{ status: 200, body: errBody(STALE_MESSAGE) }]).fetch,
        log: (l) => lines.push(l),
      },
    );
    expect(code).toBe(1);
    expect(readFileSync(out, "utf8")).toContain("stale=true");
    expect(lines.join("\n")).toContain(
      "::error::signed-commit: branch main moved since the checkout",
    );
  });

  it("returns 1 and names the problem when an input is missing", async () => {
    const lines: string[] = [];
    const code = await main({ GITHUB_REPOSITORY: "o/r" }, { log: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("the token input is required");
  });
});

describe("as a child process", () => {
  const script = join(__dirname, "..", "signed-commit", "commit.mjs");

  it("reports nothing staged in a real repository and exits 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "signed-commit-repo-"));
    dirs.push(dir);
    const git = (...args: string[]) =>
      spawnSync("git", args, {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.test",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.test",
        },
      });
    git("init", "-q");
    writeFileSync(join(dir, "f.txt"), "x");
    git("add", "f.txt");
    git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
    const out = join(dir, "..", `${dir.split("/").pop()}-out`);
    writeFileSync(out, "");
    dirs.push(out);
    const r = spawnSync(process.execPath, [script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        INPUT_TOKEN: "t",
        INPUT_BRANCH: "main",
        INPUT_MESSAGE: "m",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_OUTPUT: out,
      },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("nothing staged");
    expect(readFileSync(out, "utf8")).toContain("committed=false");
  });
});
