# registry

Typed core for talking to an OCI registry and the GitHub Packages API: package names, HTTP with retry, tag listing, manifest resolution and package-version listing and deletion.

[ghcr-tidy](../ghcr-tidy/README.md) uses it through `registry/index.ts` and direct module imports, and [branch-tidy](../branch-tidy/README.md) uses its Octokit client through [tidy-core](../tidy-core/README.md) and `registry/index.ts`. It is source shared inside this repository, not a published package, and ncc inlines it into both bundles.

| Module                     | Owns                                                                |
| -------------------------- | ------------------------------------------------------------------- |
| `registry/package-name.ts` | the branded `PackageName` type and its parser                       |
| `registry/status.ts`       | classifying an HTTP status and deciding whether to retry            |
| `registry/http.ts`         | `requestWithRetry`, the one HTTP entry point                        |
| `registry/auth.ts`         | registry bearer-token exchange, token cache and `RegistryAuthError` |
| `registry/tags.ts`         | tag listing with `Link` header pagination                           |
| `registry/manifest.ts`     | manifest and index resolution, attestation-child detection          |
| `registry/packages.ts`     | the Octokit client and Packages API version listing and deletion    |

Each module has a `*.test.ts` next to it; `npm test` (part of `task ci`) runs them with vitest from the repository root.
