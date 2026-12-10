import { describe, expect, it } from "vitest";
import { packageName } from "../../registry/package-name.js";
import { digest, tag, type Digest, type RegistryPath, type Tag } from "./domain.js";
import { FakeGhcr, version } from "./fake-ghcr.js";
import { planPackage, type PlanPackageOptions, type PlanPolicy } from "./plan.js";
import type { Clock, RegistryReader } from "./ports.js";
import type { ManifestResolution } from "../../registry/manifest.js";

const org = "pyck-ai";
const registryOwner = "pyck-ai";
const pkg = packageName("golang");

const now = new Date("2026-09-11T00:00:00Z");
const clock: Clock = { now: () => now };

const defaultPolicy: PlanPolicy = {
  retention: { keepMajors: 1, keepMinors: 3, keepPatches: 5 },
  keepDays: 30,
};

/**
 * A retention policy that keeps NOTHING versioned (top-0 majors at every
 * kind), used throughout this file for fixtures whose intent is "this
 * tag is not otherwise protected"; an unversioned tag (e.g. `latest`)
 * is retained unconditionally regardless of these numbers (see
 * `tag-kind.ts`'s module doc), so it never needs a pattern to protect it
 * any more.
 */
const noRetention = { keepMajors: 0, keepMinors: 0, keepPatches: 0 };

function options(fake: FakeGhcr, policy: PlanPolicy = defaultPolicy): PlanPackageOptions {
  return {
    org,
    registryOwner,
    packageName: pkg,
    registry: fake.registryReader(),
    packages: fake.packagesClient(),
    clock,
    policy,
  };
}

const OLD = "2020-01-01T00:00:00Z"; // far outside keepDays
const RECENT = "2026-09-10T00:00:00Z"; // within keepDays (1 day old)

describe("planPackage", () => {
  it("multi-arch index: 4 untagged children (2 platform + 2 attestation) all kept, reachable via BFS", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:index"), {
        children: [
          { digest: "sha256:amd64", platform: { architecture: "amd64" } },
          { digest: "sha256:arm64", platform: { architecture: "arm64" } },
          {
            digest: "sha256:att-amd64",
            annotations: { "vnd.docker.reference.type": "attestation-manifest" },
          },
          {
            digest: "sha256:att-arm64",
            annotations: { "vnd.docker.reference.type": "attestation-manifest" },
          },
        ],
      })
      .setManifest(digest("sha256:amd64"), {})
      .setManifest(digest("sha256:arm64"), {})
      .setManifest(digest("sha256:att-amd64"), {})
      .setManifest(digest("sha256:att-arm64"), {})
      .setTag(tag("latest"), digest("sha256:index"))
      .addVersion(version(1, "sha256:index", OLD, ["latest"]))
      .addVersion(version(2, "sha256:amd64", OLD))
      .addVersion(version(3, "sha256:arm64", OLD))
      .addVersion(version(4, "sha256:att-amd64", OLD))
      .addVersion(version(5, "sha256:att-arm64", OLD));

    const result = await planPackage(options(fake));

    // Everything is kept/reachable, so there is nothing to delete; see
    // `reachability.test.ts` for direct coverage of the 5-node BFS itself.
    expect(result).toEqual({ status: "nothing-to-do" });
  });

  it("aged-out root: root plus all 4 children in ONE group, root ordered first", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:kept"), {})
      .setManifest(digest("sha256:old"), {
        children: [
          { digest: "sha256:c1" },
          { digest: "sha256:c2" },
          { digest: "sha256:c3" },
          { digest: "sha256:c4" },
        ],
      })
      .setManifest(digest("sha256:c1"), {})
      .setManifest(digest("sha256:c2"), {})
      .setManifest(digest("sha256:c3"), {})
      .setManifest(digest("sha256:c4"), {})
      .setTag(tag("latest"), digest("sha256:kept"))
      // A versioned tag (not an arbitrary unversioned string): with
      // `noRetention` (top-0 majors), this kind's windowing excludes it
      // entirely, so "sha256:old" is not a keep-root and ages out.
      .setTag(tag("1.0"), digest("sha256:old"))
      .addVersion(version(1, "sha256:kept", RECENT, ["latest"]))
      .addVersion(version(2, "sha256:old", OLD, ["1.0"]))
      .addVersion(version(3, "sha256:c1", OLD))
      .addVersion(version(4, "sha256:c2", OLD))
      .addVersion(version(5, "sha256:c3", OLD))
      .addVersion(version(6, "sha256:c4", OLD));

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 30,
    };
    const result = await planPackage(options(fake, policy));

    expect(result.status).toBe("planned");
    if (result.status !== "planned") return;
    expect(result.deleteCount).toBe(5);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.root).toBe(digest("sha256:old"));
    expect(result.groups[0]?.members[0]).toBe(digest("sha256:old"));
    expect(result.groups[0]?.members).toHaveLength(5);
  });

  it("shared child: kept root A and unkept root B share child C; C survives, B is planned for deletion", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:a"), { children: [{ digest: "sha256:c" }] })
      .setManifest(digest("sha256:b"), { children: [{ digest: "sha256:c" }] })
      .setManifest(digest("sha256:c"), {})
      .setTag(tag("latest"), digest("sha256:a"))
      // Versioned, excluded by `noRetention`; see the "aged-out root" test above.
      .setTag(tag("1.0"), digest("sha256:b"))
      .addVersion(version(1, "sha256:a", RECENT, ["latest"]))
      .addVersion(version(2, "sha256:b", OLD, ["1.0"]))
      .addVersion(version(3, "sha256:c", OLD));

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 30,
    };
    const result = await planPackage(options(fake, policy));

    expect(result.status).toBe("planned");
    if (result.status !== "planned") return;
    expect(result.deleteCount).toBe(1);
    expect(result.groups).toEqual([{ root: digest("sha256:b"), members: [digest("sha256:b")] }]);
    // C must never be in the delete set / group membership.
    expect(result.groups.some((g) => g.members.includes(digest("sha256:c")))).toBe(false);
  });

  it("REGRESSION: stale-empty Packages tags while a registry tag points at the version: KEPT", async () => {
    // The Packages API's tags array claims this version is untagged, but
    // the registry's own tag list resolves `latest` to it. Rooting on the
    // registry (never the Packages API) must keep it. This test FAILS
    // against a model that roots on the Packages API's tags array instead.
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:a"), {})
      .setTag(tag("latest"), digest("sha256:a"))
      .addVersion(version(1, "sha256:a", OLD, [])); // Packages API: stale-empty tags

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 0,
    };
    const result = await planPackage(options(fake, policy));

    expect(result.status).toBe("nothing-to-do");
  });

  it("a digest in ALL that 404s in the registry and is unreachable is planned for deletion, not fail-closed", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:kept"), {})
      .setTag(tag("latest"), digest("sha256:kept"))
      .addVersion(version(1, "sha256:kept", RECENT, ["latest"]))
      // "sha256:stale" has NO manifest registered at all -> resolves 404,
      // but it is never walked to (not reachable from any kept root), so
      // it must never be resolved and must simply land in DELETE.
      .addVersion(version(2, "sha256:stale", OLD));

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 0,
    };
    const result = await planPackage(options(fake, policy));

    expect(result.status).toBe("planned");
    if (result.status !== "planned") return;
    expect(result.deleteCount).toBe(1);
    expect(result.groups).toEqual([
      { root: digest("sha256:stale"), members: [digest("sha256:stale")] },
    ]);
  });

  it("partially unresolvable index: root 200, one child 404 -> fail-closed, reason not-found, zero groups", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:missing" }] })
      .setManifest(digest("sha256:missing"), { notFound: true })
      .setTag(tag("latest"), digest("sha256:root"))
      .addVersion(version(1, "sha256:root", OLD, ["latest"]));

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 0,
    };
    const result = await planPackage(options(fake, policy));

    expect(result).toMatchObject({ status: "skipped", reason: "not-found" });
  });

  it("same but the child returns 429 after retries -> fail-closed, reason transient (a DIFFERENT reason)", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:flaky" }] })
      .setManifest(digest("sha256:flaky"), { transient: true })
      .setTag(tag("latest"), digest("sha256:root"))
      .addVersion(version(1, "sha256:root", OLD, ["latest"]));

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 0,
    };
    const result = await planPackage(options(fake, policy));

    expect(result).toMatchObject({ status: "skipped", reason: "transient" });
  });

  it("nothing-to-do for an empty package", async () => {
    const fake = new FakeGhcr();
    const result = await planPackage(options(fake));
    expect(result).toEqual({ status: "nothing-to-do" });
  });

  it("nothing-to-do when everything is reachable or inflight (no delete set)", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:a"), {})
      .setTag(tag("latest"), digest("sha256:a"))
      .addVersion(version(1, "sha256:a", RECENT, ["latest"]));

    const result = await planPackage(options(fake));
    expect(result).toEqual({ status: "nothing-to-do" });
  });

  it("determinism: the same fake world produces a byte-identical plan across repeated calls", async () => {
    const build = (): FakeGhcr => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:kept"), {})
        .setManifest(digest("sha256:old"), { children: [{ digest: "sha256:oc" }] })
        .setManifest(digest("sha256:oc"), {})
        .setTag(tag("latest"), digest("sha256:kept"))
        .setTag(tag("v-old"), digest("sha256:old"))
        .addVersion(version(1, "sha256:kept", RECENT, ["latest"]))
        .addVersion(version(2, "sha256:old", OLD, ["v-old"]))
        .addVersion(version(3, "sha256:oc", OLD));
      return fake;
    };
    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 30,
    };

    const first = await planPackage(options(build(), policy));
    const second = await planPackage(options(build(), policy));

    expect(first).toEqual(second);
  });

  it("determinism under concurrency: staggered resolve latencies do not change the plan", async () => {
    // Both tag resolution (roots.ts) and BFS frontier resolution
    // (reachability.ts) now resolve concurrently. This wraps a real
    // FakeGhcr world with artificial, REVERSED latency (later-registered
    // refs resolve first) to prove the emitted plan is identical to the
    // synchronous fake regardless of completion order.
    function delayed(inner: RegistryReader, delayFor: ReadonlyMap<string, number>): RegistryReader {
      return {
        listTags: (path) => inner.listTags(path),
        resolve: (path: RegistryPath, ref: Digest | Tag): Promise<ManifestResolution> => {
          const ms = delayFor.get(ref) ?? 0;
          return new Promise((resolve) => {
            setTimeout(() => {
              inner.resolve(path, ref).then(resolve);
            }, ms);
          });
        },
      };
    }

    const build = (): FakeGhcr => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:index"), {
          children: [
            { digest: "sha256:c1" },
            { digest: "sha256:c2" },
            { digest: "sha256:c3" },
            { digest: "sha256:c4" },
          ],
        })
        .setManifest(digest("sha256:c1"), {})
        .setManifest(digest("sha256:c2"), {})
        .setManifest(digest("sha256:c3"), {})
        .setManifest(digest("sha256:c4"), {})
        .setTag(tag("latest"), digest("sha256:index"))
        .setTag(tag("v-old"), digest("sha256:index"))
        .addVersion(version(1, "sha256:index", RECENT, ["latest", "v-old"]))
        .addVersion(version(2, "sha256:c1", OLD))
        .addVersion(version(3, "sha256:c2", OLD))
        .addVersion(version(4, "sha256:c3", OLD))
        .addVersion(version(5, "sha256:c4", OLD));
      return fake;
    };

    // Deliberately inverted vs. discovery order: the LAST child discovered
    // resolves FIRST, so a naive implementation relying on completion
    // order (rather than list/frontier order) would produce a different
    // `edges`/`rootChildren` insertion order or a different reported
    // failure in a failing variant.
    const delayFor = new Map<string, number>([
      ["latest", 8],
      ["v-old", 6],
      ["sha256:c1", 8],
      ["sha256:c2", 6],
      ["sha256:c3", 4],
      ["sha256:c4", 2],
    ]);

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 30,
    };

    const baseline = await planPackage(options(build(), policy));
    const withJitter = await planPackage({
      ...options(build(), policy),
      registry: delayed(build().registryReader(), delayFor),
    });

    expect(withJitter).toEqual(baseline);
  });

  it("fail-closed under concurrency: with multiple failing children, the FIRST in discovery order is always reported", async () => {
    const fake = new FakeGhcr();
    fake
      .setManifest(digest("sha256:index"), {
        children: [{ digest: "sha256:bad-a" }, { digest: "sha256:bad-b" }],
      })
      .setManifest(digest("sha256:bad-a"), { notFound: true })
      .setManifest(digest("sha256:bad-b"), { notFound: true })
      .setTag(tag("latest"), digest("sha256:index"))
      .addVersion(version(1, "sha256:index", OLD, ["latest"]))
      .addVersion(version(2, "sha256:bad-a", OLD))
      .addVersion(version(3, "sha256:bad-b", OLD));

    // "bad-b" (discovered second) resolves before "bad-a" (discovered
    // first); the report must still name "bad-a", proving the BFS
    // frontier's failure selection is order-based, not race-based.
    const inner = fake.registryReader();
    const registry: RegistryReader = {
      listTags: (path) => inner.listTags(path),
      resolve: (path: RegistryPath, ref: Digest | Tag): Promise<ManifestResolution> => {
        const ms = ref === "sha256:bad-a" ? 8 : 0;
        return new Promise((resolve) => {
          setTimeout(() => {
            inner.resolve(path, ref).then(resolve);
          }, ms);
        });
      },
    };

    const policy: PlanPolicy = {
      retention: noRetention,
      keepDays: 30,
    };
    const result = await planPackage({ ...options(fake, policy), registry });

    expect(result).toEqual({
      status: "skipped",
      reason: "not-found",
      detail: "descendant sha256:bad-a of root sha256:index failed to resolve",
    });
  });

  describe("a tagged index outside its window but younger than keepDays", () => {
    // GHCR reuses the old version row (and its old created_at) for a
    // byte-identical platform manifest pushed again under a new index, so a
    // child can be older than its parent index. The tag must keep resolving
    // for as long as the index survives.
    function world(indexCreatedAt: string | null): FakeGhcr {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:kept"), {})
        .setManifest(digest("sha256:young-index"), {
          children: [
            { digest: "sha256:old-amd64", platform: { architecture: "amd64" } },
            { digest: "sha256:old-arm64", platform: { architecture: "arm64" } },
            {
              digest: "sha256:att",
              annotations: { "vnd.docker.reference.type": "attestation-manifest" },
            },
          ],
        })
        .setManifest(digest("sha256:old-amd64"), {})
        .setManifest(digest("sha256:old-arm64"), {})
        .setManifest(digest("sha256:att"), {})
        .setTag(tag("latest"), digest("sha256:kept"))
        .setTag(tag("1.0"), digest("sha256:young-index"))
        .addVersion(version(10, "sha256:kept", RECENT, ["latest"]))
        .addVersion(version(1, "sha256:old-amd64", OLD))
        .addVersion(version(2, "sha256:old-arm64", OLD))
        .addVersion(version(11, "sha256:att", RECENT));
      if (indexCreatedAt !== null) {
        fake.addVersion(version(12, "sha256:young-index", indexCreatedAt, ["1.0"]));
      }
      return fake;
    }
    const policy: PlanPolicy = { retention: noRetention, keepDays: 30 };

    it("keeps the children of a young tagged index even when their own version rows are old", async () => {
      const result = await planPackage(options(world(RECENT), policy));

      expect(result).toEqual({ status: "nothing-to-do" });
    });

    it("keeps the children of a tagged root that has no version row (age unknown counts as young)", async () => {
      const result = await planPackage(options(world(null), policy));

      expect(result).toEqual({ status: "nothing-to-do" });
    });

    it("still retires an OLD index with its children as one group, index first", async () => {
      const result = await planPackage(options(world(OLD), policy));

      expect(result.status).toBe("planned");
      if (result.status !== "planned") return;
      // The attestation row is RECENT, so it survives by age; the index and
      // its two old platform children go together, index first.
      expect(result.deleteCount).toBe(3);
      expect(result.groups).toHaveLength(1);
      expect(result.groups[0]?.root).toBe(digest("sha256:young-index"));
      expect(result.groups[0]?.members[0]).toBe(digest("sha256:young-index"));
      expect(result.groups[0]?.members).toHaveLength(3);
    });
  });

  it("property: over random small manifest DAGs, no tagged manifest outside DELETE has a descendant in DELETE", async () => {
    // Deterministic LCG so a failure reproduces from the printed seed.
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed;
      const rand = (n: number): number => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state % n;
      };
      const nodeCount = 3 + rand(6);
      const names = Array.from({ length: nodeCount }, (_, i) => `sha256:n${i}`);
      const fake = new FakeGhcr();
      const childrenOf = new Map<string, string[]>();
      for (const [i, name] of names.entries()) {
        // Edges only point to higher indexes: a DAG by construction.
        const kids = names.slice(i + 1).filter(() => rand(3) === 0);
        childrenOf.set(name, kids);
        fake.setManifest(digest(name), { children: kids.map((k) => ({ digest: k })) });
        // Some digests have no version row at all (unknown age).
        if (rand(8) !== 0) {
          fake.addVersion(version(i + 1, name, rand(2) === 0 ? OLD : RECENT));
        }
      }
      const tagged = new Set<string>();
      for (const [i, name] of names.entries()) {
        if (rand(3) === 0) {
          fake.setTag(tag(`${1 + rand(3)}.${i}`), digest(name));
          tagged.add(name);
        }
      }
      const policy: PlanPolicy = {
        retention: { keepMajors: rand(3), keepMinors: rand(3), keepPatches: rand(3) },
        keepDays: 30,
      };

      const result = await planPackage(options(fake, policy));
      const deleted = new Set<string>(
        result.status === "planned" ? result.groups.flatMap((g) => g.members) : [],
      );
      const descendants = (name: string): string[] =>
        (childrenOf.get(name) ?? []).flatMap((k) => [k, ...descendants(k)]);
      for (const root of tagged) {
        if (deleted.has(root)) continue;
        const lost = descendants(root).filter((d) => deleted.has(d));
        expect(lost, `seed ${seed}: tagged ${root} survives but loses ${lost.join(",")}`).toEqual(
          [],
        );
      }
    }
  });

  describe("deleteBrokenRoots", () => {
    // Mirrors the "partially unresolvable index" fixture above (a proven
    // 404 on a keep-root's only child) but exercises the opt-in
    // remediation path instead of the default fail-closed one.
    function brokenRootFixture(): FakeGhcr {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:missing" }] })
        .setManifest(digest("sha256:missing"), { notFound: true })
        .setTag(tag("latest"), digest("sha256:root"))
        .addVersion(version(1, "sha256:root", OLD, ["latest"]));
      return fake;
    }

    const brokenRootPolicy: PlanPolicy = {
      retention: noRetention,
      keepDays: 0,
    };

    it("a root with a genuinely missing descendant IS deleted when the mode is on", async () => {
      const fake = brokenRootFixture();
      const result = await planPackage({
        ...options(fake, brokenRootPolicy),
        deleteBrokenRoots: true,
      });

      expect(result.status).toBe("planned");
      if (result.status !== "planned") return;
      expect(result.deleteCount).toBe(1);
      expect(result.groups).toEqual([
        { root: digest("sha256:root"), members: [digest("sha256:root")] },
      ]);
      expect(result.brokenRootDigests).toEqual([digest("sha256:root")]);
    });

    it("the same root is NOT deleted when the mode is off (default)", async () => {
      const fake = brokenRootFixture();
      const result = await planPackage(options(fake, brokenRootPolicy));

      expect(result).toMatchObject({ status: "skipped", reason: "not-found" });
    });

    it("a healthy, fully-resolving root is NEVER deleted with the mode on", async () => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:healthy"), {})
        .setTag(tag("latest"), digest("sha256:healthy"))
        .addVersion(version(1, "sha256:healthy", OLD, ["latest"]));

      const result = await planPackage({
        ...options(fake, brokenRootPolicy),
        deleteBrokenRoots: true,
      });

      // Nothing broken, nothing unreachable -> nothing to do at all.
      expect(result).toEqual({ status: "nothing-to-do" });
    });

    it("a descendant failing with a transient/5xx error does NOT qualify its root, even with the mode on", async () => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:flaky" }] })
        .setManifest(digest("sha256:flaky"), { transient: true })
        .setTag(tag("latest"), digest("sha256:root"))
        .addVersion(version(1, "sha256:root", OLD, ["latest"]));

      const result = await planPackage({
        ...options(fake, brokenRootPolicy),
        deleteBrokenRoots: true,
      });

      expect(result).toMatchObject({ status: "skipped", reason: "transient" });
    });

    it("a proven-broken root within the grace window is left alone (existing graceDays machinery still applies)", async () => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:missing" }] })
        .setManifest(digest("sha256:missing"), { notFound: true })
        .setTag(tag("latest"), digest("sha256:root"))
        .addVersion(version(1, "sha256:root", RECENT, ["latest"]));

      const recentPolicy: PlanPolicy = {
        retention: noRetention,
        keepDays: 30,
      };
      const result = await planPackage({
        ...options(fake, recentPolicy),
        deleteBrokenRoots: true,
      });

      expect(result).toEqual({ status: "nothing-to-do" });
    });

    it("the rest of the package is still planned normally alongside a broken root", async () => {
      const fake = new FakeGhcr();
      fake
        .setManifest(digest("sha256:root"), { children: [{ digest: "sha256:missing" }] })
        .setManifest(digest("sha256:missing"), { notFound: true })
        .setManifest(digest("sha256:healthy"), {})
        .setManifest(digest("sha256:old"), {})
        .setTag(tag("broken"), digest("sha256:root"))
        .setTag(tag("latest"), digest("sha256:healthy"))
        .addVersion(version(1, "sha256:root", OLD, ["broken"]))
        .addVersion(version(2, "sha256:healthy", OLD, ["latest"]))
        .addVersion(version(3, "sha256:old", OLD));

      const policy: PlanPolicy = {
        retention: noRetention,
        keepDays: 0,
      };
      const result = await planPackage({ ...options(fake, policy), deleteBrokenRoots: true });

      expect(result.status).toBe("planned");
      if (result.status !== "planned") return;
      // The healthy root and its tag are untouched; the unreferenced,
      // unprotected "old" digest and the proven-broken "root" both land
      // in DELETE.
      expect(result.deleteCount).toBe(2);
      expect(result.brokenRootDigests).toEqual([digest("sha256:root")]);
      expect(result.groups.map((g) => g.root).sort()).toEqual(
        [digest("sha256:old"), digest("sha256:root")].sort(),
      );
    });
  });
});
