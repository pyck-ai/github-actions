# Sources

Where the rules, text and files of this repository come from. Adapted work names the
commit it was taken from; evidence quotes the sentence a rule rests on and the date it
was read. A source that later changes its wording does not change a rule here; a change
here is a reviewed pull request.

## Evidence

### [signed-commit/README.md](../signed-commit/README.md)

| Rule                                                                                                     | Source                                                                                                                                                                   | Quote                                                                                                                                                                                                                                                     | Read on    |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A GitHub App's commit is signed only when created through the API with no author, committer or signature | [GitHub Docs, About commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification) | "Signature verification for bots will only work if the request is verified and authenticated as the GitHub App or bot and contains no custom author information, custom committer information, and no custom signature information, such as Commits API." | 2026-12-08 |

### [s3-cache/README.md](../s3-cache/README.md)

| Rule                                                 | Source                                                                                                                                                   | Quote                                                                                | Read on    |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------- |
| A cache server error is a warning, not a job failure | [runs-on/cache, src/custom/cache.ts at 88d9064](https://github.com/runs-on/cache/blob/88d90644011a3a9957fd141a106f5a94f9794203/src/custom/cache.ts#L167) | "Supress all non-validation cache related errors because caching should be optional" | 2026-12-09 |
