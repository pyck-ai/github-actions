# signed-commit

<!-- toc
## Contents

- [Usage](#usage)
- [Behaviour](#behaviour)
- [When the branch moved](#when-the-branch-moved)
- [Retries](#retries)
- [Why the API and not git](#why-the-api-and-not-git)
-->

Commits the staged changes to a branch through GitHub's GraphQL API, so GitHub signs the commit for the GitHub App that owns the token.

A plain JavaScript action (`node24`, no dependencies, no build step). The code is `signed-commit/commit.mjs`; the inputs and outputs are declared in `signed-commit/action.yml`.

## Usage

Check out the branch tip you commit to, change files, stage them with `git add`, then run the action. The token must belong to a GitHub App with `contents: write` on the repository; a branch ruleset must let that App push.

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - id: app
        uses: actions/create-github-app-token@<sha>
        with:
          app-id: ${{ vars.APP_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
      - uses: actions/checkout@<sha>
        with:
          ref: main
          token: ${{ steps.app.outputs.token }}
          persist-credentials: false
      - run: task render && git add -A
      - id: commit
        uses: pyck-ai/github-actions/signed-commit@<sha>
        with:
          token: ${{ steps.app.outputs.token }}
          branch: main
          message: |
            deploy: render manifests

            Rendered from ${{ github.sha }}.
```

| Input         | Required | Default                                                     | Meaning                                           |
| ------------- | -------- | ----------------------------------------------------------- | ------------------------------------------------- |
| `token`       | yes      |                                                             | The GitHub App installation token.                |
| `branch`      | yes      |                                                             | The branch to commit to. It must exist.           |
| `message`     | yes      |                                                             | First line is the headline, the rest is the body. |
| `repository`  | no       | `GITHUB_REPOSITORY`                                         | `owner/name` to commit to.                        |
| `graphql-url` | no       | `GITHUB_GRAPHQL_URL`, else `https://api.github.com/graphql` | The GraphQL endpoint.                             |

| Output      | Meaning                                                                  |
| ----------- | ------------------------------------------------------------------------ |
| `sha`       | The new commit's oid. Empty when nothing was committed.                  |
| `url`       | The new commit's URL. Empty when nothing was committed.                  |
| `committed` | `true` when a commit was created, `false` when nothing was staged.       |
| `stale`     | `true` when the step failed because the branch moved since the checkout. |

## Behaviour

- The staged changes are read from the git index relative to `HEAD` (`git diff --cached --no-renames --name-status -z`). A deletion goes to `fileChanges.deletions`, everything else to `fileChanges.additions` with the content from the index (`git show :<path>`, not the working tree), as base64 of the raw bytes, so binary files survive. A rename is sent as a deletion and an addition.
- The new commit goes on top of `git rev-parse HEAD` (`expectedHeadOid`). The request sets no author, committer or signature.
- Nothing staged is not an error: `committed=false`, `sha` empty, exit 0, and no request is sent.
- A transient failure is retried: HTTP 499, 500, 502, 503 or 504, or a network error. There are at most 3 attempts, with 2 s and then 4 s between them (or the `retry-after` the response carries, when longer), and each retry logs one line with the attempt number and the status. The 120 s request timeout is not retried. See [Retries](#retries).
- Any other GraphQL or HTTP error, and the last failed attempt, fails the step with the message, cut to 2000 characters. After retries the message says `(after 3 attempts)` and to rerun the job. The token is never printed.
- The step logs the URL of the new commit.

## When the branch moved

Another job may push to the branch between your checkout and the commit. GitHub then refuses the commit with `Expected branch to point to "<sha>" but it did not.  Pull and try again.` The action does not retry this: it sets `stale=true` and fails the step with a message naming the branch and the head it expected. Nothing was committed. Rerun the job; the new run checks out the new tip.

Two rules for the caller follow:

- Check out the tip of the branch you commit to (`ref: <branch>` in `actions/checkout`). The commit goes on top of `HEAD`, so a checkout of an older commit is stale from the start.
- Put the step before any step that applies the change (a deploy, a push to another system). A failed step stops the job, so nothing later runs on a change that was not committed.

## Retries

GitHub's gateway sometimes answers a request with an empty `HTTP 499` or a 5xx although nothing is wrong with the request; the same call works a moment later. The action retries those answers and network errors (see [Behaviour](#behaviour)), as GitHub advises: it backs off exponentially (2 s, then 4 s), or waits the `retry-after` seconds of the response (at most 60 s) when that is longer, and it gives up after 3 attempts. A GraphQL error, a stale head, the request timeout and any other 4xx are never retried.

A retry cannot create a second commit. Every attempt sends the same `expectedHeadOid`, so if an earlier attempt did land on GitHub's side, the next one is refused as stale. The action cannot tell its own commit from someone else's push, so it does not report success then. It sets `stale=true` and fails the step with `stale after a transient error ... The commit may have landed`. When the retries run out the step fails with `(after 3 attempts)` and the same advice. When a transient failure is followed by a failure that is not retried (for example a 401), the error lists the failed attempts and says an earlier attempt may have landed. In every case rerun the job: the rerun checks out the new tip. If the commit landed, it finds nothing staged, exits 0 with `committed=false` and runs the later steps (a deploy that applies after this step then runs); if it did not land, the rerun commits again.

## Why the API and not git

A commit made with `git commit` on the runner is unsigned and carries whatever author git is configured with. GitHub signs a commit for a GitHub App only when the App creates it through the API with nothing of its own set. GitHub Docs, "About commit signature verification", section "Signature verification for bots":

> Signature verification for bots will only work if the request is verified and authenticated as the GitHub App or bot and contains no custom author information, custom committer information, and no custom signature information, such as Commits API.

The `createCommitOnBranch` mutation takes no author or signature, so the commit is authored by the App (`<app>[bot]`) and shows as verified. Its source is listed in [docs/sources.md](../docs/sources.md).
