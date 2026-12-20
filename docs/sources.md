---
public: true
---

# Sources

Where the rules, text and files of this repository come from. Adapted work names the
commit it was taken from; evidence quotes the sentence a rule rests on and the date it
was read. A source that later changes its wording does not change a rule here; a change
here is a reviewed pull request.

## Adapted work

| Project                                                                     | Author      | Commit                                     | Licence    | Licence file                                                          |
| --------------------------------------------------------------------------- | ----------- | ------------------------------------------ | ---------- | --------------------------------------------------------------------- |
| [docker/setup-buildx-action](https://github.com/docker/setup-buildx-action) | Docker Inc. | `f87e5991a6d7451dcb8d9637bfbc97413f497069` | Apache-2.0 | [setup-buildx/LICENSE.apache-2.0](../setup-buildx/LICENSE.apache-2.0) |
| [docker/actions-toolkit](https://github.com/docker/actions-toolkit)         | Docker Inc. | npm `@docker/actions-toolkit` 0.100.0      | Apache-2.0 | bundled into `setup-buildx/dist/`, not copied                         |

### `setup-buildx/src/main.ts` and `setup-buildx/src/state-helper.ts`

- The setup path (Docker info, buildx download only when missing, builder name, BuildKit image pull, `buildx create` with the default `docker-container` driver and BuildKit flags, `inspect --bootstrap`, the outputs, the post step that removes the builder) follows `src/main.ts` and `src/context.ts` of docker/setup-buildx-action, read on 2026-12-12, with every input at its default. The two files' input handling, the `append`, `endpoint`, TLS-context and debug-log paths are left out.
- `state-helper.ts` is `src/state-helper.ts` of docker/setup-buildx-action cut down to the two values this action saves, read on 2026-12-12.
- The detection of a builder the runner already provides is this repository's own.

## Evidence

### `.github/secret_scanning.yml`

| Rule                                                                         | Source                                                                                                                                                                                                                                 | Quote                                                                                                                                                                                         | Read on    |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `paths-ignore` in `.github/secret_scanning.yml` closes alerts in those paths | [GitHub Docs, Excluding folders and files from secret scanning](https://docs.github.com/en/code-security/secret-scanning/using-advanced-secret-scanning-and-push-protection-features/excluding-folders-and-files-from-secret-scanning) | "You can configure a `secret_scanning.yml` file to automatically close alerts found in specific directories from secret scanning, and exclude these directories included in push protection." | 2026-12-12 |

### [signed-commit/README.md](../signed-commit/README.md)

| Rule                                                                                                     | Source                                                                                                                                                                   | Quote                                                                                                                                                                                                                                                     | Read on    |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A GitHub App's commit is signed only when created through the API with no author, committer or signature | [GitHub Docs, About commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification) | "Signature verification for bots will only work if the request is verified and authenticated as the GitHub App or bot and contains no custom author information, custom committer information, and no custom signature information, such as Commits API." | 2026-12-08 |

### [signed-commit/README.md](../signed-commit/README.md), retries

| Rule                                                                                       | Source                                                                                                                                         | Quote                                                                                                                                                                                                                                                             | Read on    |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Wait the `retry-after` header when present, otherwise back off exponentially, then give up | [GitHub Docs, Best practices for using the REST API](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) | "If the `retry-after` response header is present, you should not retry your request until after that many seconds has elapsed." and "wait for an exponentially increasing amount of time between retries, and throw an error after a specific number of retries." | 2026-12-20 |

### [s3-cache/README.md](../s3-cache/README.md)

| Rule                                                 | Source                                                                                                                                                   | Quote                                                                                | Read on    |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------- |
| A cache server error is a warning, not a job failure | [runs-on/cache, src/custom/cache.ts at 88d9064](https://github.com/runs-on/cache/blob/88d90644011a3a9957fd141a106f5a94f9794203/src/custom/cache.ts#L167) | "Supress all non-validation cache related errors because caching should be optional" | 2026-12-09 |

### [s3-cache/README.md](../s3-cache/README.md) and [setup-go/README.md](../setup-go/README.md), settings from the runner

| Rule                                                                   | Source                                                                                                            | Quote                                                                                                                                               | Read on    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A workflow cannot read the runner's own environment, only a script can | [GitHub Docs, Contexts, env context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts) | "The env context contains variables that have been set in a workflow, job, or step. It does not contain variables inherited by the runner process." | 2026-12-09 |

### [setup-go/README.md](../setup-go/README.md)

| Rule                                                                          | Source                                                                                                                           | Quote                                                                                                                                                                                     | Read on    |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| GOPRIVATE alone skips the proxy and the checksum database for private modules | `go help private` (Go 1.27.4)                                                                                                    | "the GONOPROXY and GONOSUMDB environment variables accept the same kind of glob list and override GOPRIVATE for the specific decision of whether to use the proxy and checksum database." | 2026-12-09 |
| The `toolchain` line wins over the `go` line                                  | [actions/setup-go README at v7.1.0](https://github.com/actions/setup-go/blob/d8cbb8045d7f43706b9177cceb36c1f91a6644d5/README.md) | "If the `toolchain` directive is present, its version is used; otherwise, the action falls back to the `go` directive."                                                                   | 2026-12-09 |
