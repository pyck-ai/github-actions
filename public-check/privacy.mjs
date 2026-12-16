// The privacy rules shared by docs-check (the pages docs.pyck.cloud publishes) and public-check (every tracked text
// file of a public repository): which hosts, addresses and environment names of ours may appear in public text.
//
// Plain ESM, Node stdlib only. One copy: both actions import it, so they cannot disagree on what is private.

import { UsageError } from "../docs-strip/strip.mjs";

// Our domains. A host below one of them must be on the allow list; the bare domain itself passes (the company name).
export const OWN_DOMAIN = /(?:^|\.)(pyck\.(?:cloud|dev|ai|io))$/i;
// Tailscale hosts (a machine name below a tailnet): never public.
const TAILNET_HOST = /\.ts\.net$/;
// Public hosts and addresses, lowercase. The `privacy-allow` file adds to them.
const PUBLIC_HOSTS = [
  "docs.pyck.cloud",
  "eu.pyck.cloud",
  "ips.pyck.cloud",
  "barcodes.pyck.cloud",
  "demo.pyck.cloud",
  "_pyck.pyck.cloud",
  "debug.pyck.cloud",
];
const PUBLIC_EMAILS = ["support@pyck.io", "hello@pyck.ai"];
// Error domains of our services (google.rpc.ErrorInfo): `api.pyck.ai` and one label in front of it.
const ERROR_DOMAIN = /^(?:[a-z0-9-]+\.)?api\.pyck\.ai$/;
// A first label that names an environment.
const ENV_LABEL = /^(?:dev|test|staging|nonprod)$/i;
const HOST_NAME = /(?<![\w.-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)/g;
// Names that reveal only the scheme of our environments and clusters, not a real one.
const ENV_PATTERNS = [
  {
    re: /(?<![\w-])pyck-(?:dev|test|prod|demo|nonprod|staging)(?![A-Za-z0-9_])(?:-[A-Za-z0-9-]*[A-Za-z0-9])?/gi,
    what: "environment name pattern pyck-<dev|test|prod|demo|nonprod|staging>",
  },
  { re: /(?<![\w-])[\w-]*nonprod[\w-]*/gi, what: "environment name pattern *nonprod*" },
  {
    // Lowercase only: "EU-wide" is prose. Cloud region codes such as eu-west-1 are no cluster names.
    re: /(?<![\w-])eu-(?!(?:north|south|east|west|central)-\d+(?![\w-]))[a-z0-9-]*[a-z0-9](?![\w-])/g,
    what: "cluster or region name pattern eu-*",
  },
];

/**
 * The allow lists of the privacy check: `{ hosts, emails, names }`, lowercase sets. Built in: PUBLIC_HOSTS and
 * PUBLIC_EMAILS; `text` is the content of a `privacy-allow` file, one entry per line (a line with "@" is an address,
 * a line with "." a host, any other line a name that ENV_PATTERNS would flag), `#` starts a comment.
 */
export function parsePrivacyAllow(text = "") {
  const hosts = new Set(PUBLIC_HOSTS);
  const emails = new Set(PUBLIC_EMAILS);
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const entry = line
      .replace(/(^|\s)#.*$/, "")
      .trim()
      .toLowerCase();
    if (!entry) continue;
    (entry.includes("@") ? emails : entry.includes(".") ? hosts : names).add(entry);
  }
  return { hosts, emails, names };
}

export const escapeWord = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The deny list of the privacy check from the content of a `privacy-deny` file: one word or `/regex/` per line, `#`
 * starts a comment. Returns [{ source, re }]; every entry matches as a whole word (not inside a longer word or
 * hyphenated name), case-insensitive. Throws a UsageError for a regex that does not compile.
 */
export function parsePrivacyDeny(text = "") {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const entry = line.replace(/(^|\s)#.*$/, "").trim();
    if (!entry) continue;
    const isRegex = entry.length > 2 && entry.startsWith("/") && entry.endsWith("/");
    const body = isRegex ? entry.slice(1, -1) : escapeWord(entry);
    try {
      out.push({ source: entry, re: new RegExp(`(?<![\\w-])(?:${body})(?![\\w-])`, "gi") });
    } catch (err) {
      throw new UsageError(`privacy-deny entry ${entry} is not a regex: ${err.message}`);
    }
  }
  return out;
}

const PLACEHOLDER_FIX = "Use a placeholder, move the detail to an internal page";

/**
 * The private names in one Markdown file, every line read (code, links and front matter included):
 * [{ line, match, why }]. `allow` is parsePrivacyAllow's result, `deny` parsePrivacyDeny's.
 */
export function privacyHits(md, allow = parsePrivacyAllow(), deny = []) {
  const out = [];
  md.split(/\r?\n/).forEach((original, n) => {
    const spans = [];
    const add = (index, match, why) => {
      const end = index + match.length;
      if (spans.some(([s, e]) => index < e && end > s)) return;
      spans.push([index, end]);
      out.push({ line: n + 1, match, why });
    };
    // An address at our domains is judged as a whole, so its host part is not reported again.
    let text = original;
    for (const m of original.matchAll(EMAIL)) {
      const domain = OWN_DOMAIN.exec(m[1])?.[1];
      if (!domain) continue;
      text = text.slice(0, m.index) + " ".repeat(m[0].length) + text.slice(m.index + m[0].length);
      if (allow.emails.has(m[0].toLowerCase())) continue;
      add(
        m.index,
        m[0],
        `email address at ${domain.toLowerCase()} is not on the allow list. ${PLACEHOLDER_FIX} (an address such as user@example.com), or add a public address to privacy-allow`,
      );
    }
    // A percent-escape is no part of a name: in `https%3A%2F%2Fdocs.pyck.cloud` the host is docs.pyck.cloud.
    text = text.replace(/%[0-9a-f]{2}/gi, "   ");
    for (const m of text.matchAll(HOST_NAME)) {
      // An underscore ends the last label: a host in Markdown emphasis (underscores around it) or followed by `_x`
      // is still that host.
      const shown = m[0].replace(/_[^.]*$/, "");
      const name = shown.toLowerCase();
      // A Tailscale name is a private machine, whoever's tailnet it is, and there is no public one to allow.
      if (TAILNET_HOST.test(name) && !allow.hosts.has(name)) {
        add(
          m.index,
          shown,
          `host on a tailnet (ts.net) names a private machine. ${PLACEHOLDER_FIX} (a host such as example.com), or add a public host to privacy-allow`,
        );
        continue;
      }
      // A name ending in .localhost is no host of ours, so it never matches OWN_DOMAIN.
      const own = OWN_DOMAIN.exec(name);
      // `_docs.pyck.cloud_` is an allowed host in emphasis; a leading "_" is part of a name only when the list says so.
      const bare = name.replace(/^_+/, "");
      const allowed = allow.hosts.has(name) || allow.hosts.has(bare);
      if (!own || name === own[1] || allowed || ERROR_DOMAIN.test(bare)) continue;
      const env = ENV_LABEL.test(name.split(".")[0])
        ? `; a ${name.split(".")[0]}. sub-domain names an environment`
        : "";
      add(
        m.index,
        shown,
        `host under ${own[1]} is not on the allow list${env}. ${PLACEHOLDER_FIX} (a host such as example.com), or add a public host to privacy-allow`,
      );
    }
    for (const { re, what } of ENV_PATTERNS) {
      for (const m of text.matchAll(re)) {
        if (allow.names.has(m[0].toLowerCase())) continue;
        add(
          m.index,
          m[0],
          `${what}, which names a private environment or cluster. ${PLACEHOLDER_FIX} (<env>, <cluster>)`,
        );
      }
    }
    for (const { source, re } of deny) {
      for (const m of text.matchAll(re)) {
        add(
          m.index,
          m[0],
          `on the repo's privacy-deny list (${source}). ${PLACEHOLDER_FIX}, or remove the entry if it is public`,
        );
      }
    }
  });
  return out;
}

/** The privacy check: every page with `public: true` (`pages`: [{ name, md }], internal blocks left out). */
export function checkPrivacy({ pages, allow, deny }) {
  const found = [];
  for (const { name, md } of pages) {
    for (const h of privacyHits(md, allow, deny)) {
      found.push(`${name}:${h.line}: privacy: ${h.match} (${h.why})`);
    }
  }
  return { found, pages: pages.length };
}
