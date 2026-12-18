# Maintainer runbook

For whoever holds the merge button. The mindset for a public
repository: anyone can read, anyone can propose, and bots will try.
The settings below make reading free and changing hard.

## One-time repository settings

Work through these in **Settings** after creating the repository.
They cannot be set from files in the repo, so this list is the record
of what should be on.

### Account level

- **Two-factor authentication on**, with an authenticator app, and
  recovery codes saved somewhere offline. This is the single most
  important setting; the repository is only as safe as the account
  that owns it.
- No personal access tokens with broad power lying around. If a token
  is ever needed (for example a future submission bot), make it
  fine-grained: this one repository only, the smallest permissions
  that work, with an expiry date. The extension itself never carries a
  token for browsing or installing.
- The maintainer account is the only writer at launch. Adding a second
  maintainer is a deliberate decision, not a convenience.

### General

- Description: "Community collections for Fallout 34, listed for the
  Fallout 34 Support Vortex extension."
- **Features:** turn **off** Wikis and Projects (unused surfaces are
  spam targets). Leave Issues on; submissions use them. Leave
  Discussions off until there is a community to discuss with.
- **Pull Requests:** allow squash merging only; untick merge commits
  and rebase merging, so history stays one clean entry per accepted
  collection. Tick "Automatically delete head branches".

### Branch rules for `main`

Add a ruleset (or classic branch protection) for `main`:

- Require a pull request before merging. No direct pushes, by anyone,
  including the owner — this prevents accidents as much as attacks.
  (The very first starter commit is the one exception, made before the
  ruleset exists.)
- Require **zero** approving reviews, dismiss stale approvals when
  new commits are pushed, and require review from a code owner.
  Zero is deliberate: the submit bot opens listing pull requests and
  the publish bot merges them, but both are the same
  `github-actions[bot]` identity and GitHub refuses self-approval,
  so a one-approval rule would stall every zip submission waiting
  for a human. `.github/CODEOWNERS` names only the trust files
  (`schema/`, `tools/`, `.github/`, `docs/`), so listing pull
  requests merge on the automated checks while trust changes still
  wait for the maintainer's code-owner review. Only accounts with
  write access can merge at all, so a stranger's pull request still
  cannot land without the publish bot's guardrails passing.
- Require the **Validate registry** check to pass before merging.
- Block force pushes and branch deletion. History cannot be rewritten
  or erased, so anything ever published stays auditable.
- Require conversation resolution before merging, so review comments
  cannot be silently ignored.

### Code security

Enable everything offered free for public repositories: Dependabot
alerts, Dependabot security updates, secret scanning, and **push
protection** (blocks a commit containing a leaked password or key
before it lands). Enable **private vulnerability reporting** under
Security, so problems arrive privately instead of as public issues.

### Actions

- Workflow permissions: **Read repository contents** as the default,
  and tick **Allow GitHub Actions to create and approve pull
  requests**. The Validate workflow stays read-only; only the Publish
  workflow requests write permissions, in its own file, and it runs
  trusted base-branch code after validation succeeds.
- Fork pull request workflows: require approval for **all** outside
  collaborators. This does not block collection submissions: the
  Validate workflow triggers on `pull_request_target`, which runs the
  trusted base branch's workflow and checker regardless of approval
  settings, with the submission checked out as data only and never
  executed. The approval setting still stops a stranger's modified
  workflow files from running.
- Third-party action steps are pinned to an exact commit SHA in the
  workflow file, so a compromised upstream cannot silently change what
  runs. Dependabot watches for updates to the pin.

### Moderation

Know where **Moderation → Interaction limits** is. If spam arrives,
one click limits interactions to existing users for a day, a week, or
a month.

## How publishing works

Collection submissions publish automatically. The Validate workflow
checks the submission as data; when it passes, the Publish workflow
re-checks the exact validated commit, that only one listing folder
plus the generated index changed, that the pull request author owns
the listing, and that the generated zip matches the index hash. Then
it creates the release, approves, and squash-merges.

A maintainer is needed only when the bot refuses — it comments on the
pull request saying why — or for takedowns, ownership transfers, and
trust-file changes. Listing does not verify that a collection works
or that its description is accurate; contents are the creator's
responsibility.

Issue-form submissions still need a maintainer to turn the zip into a
listing pull request:

```text
node tools/import-zip.mjs <submitted.zip> --collectionId <collection-id> \
  --owner <creator-github-username> --version <x.y.z> \
  --summary "<summary>"
node tools/validate.mjs
```

The owner must be the creator's GitHub account, not the maintainer's,
or the bot will refuse the maintainer's own pull request. For a
maintainer-submitted listing, merge it manually after the check
passes.

## Release zips

One release per collection version, tagged `<collection-id>-v<version>`, with
one asset named `<collection-id>-<version>.zip`. The publish bot creates it
before merging, generated deterministically so its hash matches the
index. If a pull request is rejected after its release was created,
delete the release and its tag.

## Removing a listing

Merge a change that deletes `collections/<collection-id>/` and regenerates the
index. The next catalogue refresh drops the card. Already-installed
collections on users' machines are untouched — removal stops new
downloads; it does not reach into anyone's Vortex. Delete the
collection's releases afterwards if the removal is for rights or
safety reasons.

## If something goes wrong

- A bad listing is removed as above.
- If the repository or account were ever compromised, the extension's
  hash check still protects downloads, and an extension update can
  point at a new repository address. The registry format is ours; the
  host can move.
- If the checker itself has a hole, fix it in `tools/`, add a test in
  `tools/test.mjs` that reproduces the hole, and re-run validation
  over every existing listing before merging anything else.
