import { expect, test } from "bun:test";
import { parsePrivacyAllow, parsePrivacyDeny, privacyHits } from "./privacy.mjs";

test("docs.pyck.cloud is a public host, also inside a percent-escaped URL", () => {
  const md =
    "[Docs](https://img.shields.io/website?url=https%3A%2F%2Fdocs.pyck.cloud&label=docs)\n[site](https://docs.pyck.cloud)\n";
  expect(privacyHits(md)).toEqual([]);
  expect(privacyHits("see https%3A%2F%2Fdev.pyck.cloud\n").map((h) => h.match)).toEqual([
    "dev.pyck.cloud",
  ]);
});

test("an underscore ends a host name: Markdown emphasis and a suffix do not hide it", () => {
  const hits = (text) => privacyHits(text).map((h) => h.match);
  expect(hits("_example-box.pyck.dev_ is up\n")).toEqual(["_example-box.pyck.dev"]);
  expect(hits("see example-box.pyck.dev_x\n")).toEqual(["example-box.pyck.dev"]);
  expect(hits("*_docs.pyck.cloud_*\n")).toEqual([]);
  expect(hits("my_host.pyck.dev\n")).toEqual(["my_host.pyck.dev"]);
  // The error domain stays no hit in emphasis.
  expect(hits("_api.pyck.ai_ and _inventory.api.pyck.ai_\n")).toEqual([]);
});

test("internal-only hosts and cluster names are hits, public hosts and region codes are not", () => {
  const hits = (text) => privacyHits(text).map((h) => h.match);
  expect(hits("call https://example-box.pyck.dev/v1 and box.tail1234.ts.net\n")).toEqual([
    "example-box.pyck.dev",
    "box.tail1234.ts.net",
  ]);
  expect(hits("cluster eu-example and pyck-prod-sample, region eu-west-1\n")).toEqual([
    "pyck-prod-sample",
    "eu-example",
  ]);
  expect(hits("docs.pyck.cloud and support@pyck.io\n")).toEqual([]);
});

test("the allow and deny lists extend the built-in rules", () => {
  const allow = parsePrivacyAllow("extra.pyck.cloud\n# comment\nstaff@pyck.io\n");
  expect(privacyHits("extra.pyck.cloud staff@pyck.io\n", allow)).toEqual([]);
  const deny = parsePrivacyDeny("widget-secret\n/acme-\\d+/\n");
  expect(privacyHits("a widget-secret and acme-42\n", allow, deny).map((h) => h.match)).toEqual([
    "widget-secret",
    "acme-42",
  ]);
});
