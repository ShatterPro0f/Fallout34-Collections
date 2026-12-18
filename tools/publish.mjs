#!/usr/bin/env node
// Publish bot. Runs from the trusted base branch after the Validate
// workflow succeeds on a submission pull request. It re-checks every
// guardrail itself — exact commit, one listing folder, listing owner,
// registry validity, release hash — then creates the release zip,
// approves, and squash-merges. Anything that fails a guardrail is
// left for a maintainer with a comment saying why.
//
// Submitted files are read as data from the pr-head checkout and are
// never executed. This script and the checker come from main.

import fs from 'node:fs';
import path from 'node:path';
import {
  loadRegistry,
  releaseAssetName,
  releaseTag,
  sha256,
} from './lib/registry.mjs';
import {
  classifyChangedFiles,
  ownershipErrors,
  updateErrors,
} from './lib/publish.mjs';

const token = process.env.GH_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
const eventPath = process.env.GITHUB_EVENT_PATH;
const prHeadRoot = process.argv[2] || 'pr-head';

if (!token || !repo || !eventPath) {
  console.error('GH_TOKEN, GITHUB_REPOSITORY, and GITHUB_EVENT_PATH '
    + 'must be set (this script runs inside GitHub Actions).');
  process.exit(2);
}

const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
const run = event.workflow_run;
// Two doors in: a validated pull request (workflow_run), or the
// zip-only submit bot dispatching us for the pull request it opened
// (repository_dispatch; pull requests opened with GITHUB_TOKEN do
// not trigger workflows, so the submit bot hands over explicitly).
const dispatchedPr = event.action === 'publish-submission'
  ? event.client_payload?.pr_number : null;
if (!dispatchedPr && (!run || run.conclusion !== 'success'
    || run.event !== 'pull_request_target')) {
  console.log('Not a successful validation of a pull request; '
    + 'nothing to publish.');
  process.exit(0);
}
let headSha = run?.head_sha;

async function api(method, route, body, raw = null) {
  const response = await fetch(`https://api.github.com${route}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(raw ? { 'content-type': raw.contentType } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ? raw.data : (body ? JSON.stringify(body) : undefined),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

async function refuse(prNumber, reasons) {
  const marker = '<!-- fallout34-publish-bot -->';
  const body = `${marker}\nAutomatic publishing stopped here, so a `
    + 'maintainer needs to look at this one:\n\n'
    + reasons.map((reason) => `- ${reason}`).join('\n');
  const comments = await api(
    'GET', `/repos/${repo}/issues/${prNumber}/comments?per_page=100`);
  const already = Array.isArray(comments.data)
    && comments.data.some((comment) => comment.body?.includes(marker)
      && comment.body === body);
  if (!already) {
    await api('POST', `/repos/${repo}/issues/${prNumber}/comments`,
      { body });
  }
  console.error(`Refused: ${reasons.join('; ')}`);
  process.exit(0);
}

// Find the open pull request this validation ran for, pinned to the
// exact commit that passed.
let pr = null;
if (dispatchedPr) {
  const result = await api('GET', `/repos/${repo}/pulls/${dispatchedPr}`);
  if (result.status === 200 && result.data.state === 'open'
      && result.data.base?.ref === 'main') {
    pr = result.data;
    headSha = pr.head.sha;
  }
} else {
  const associated = await api(
    'GET', `/repos/${repo}/commits/${headSha}/pulls`);
  pr = Array.isArray(associated.data)
    ? associated.data.find((candidate) => candidate.state === 'open'
      && candidate.base?.ref === 'main'
      && candidate.head?.sha === headSha)
    : null;
}
if (!pr) {
  console.log('No open pull request matches the validated commit; '
    + 'nothing to publish.');
  process.exit(0);
}

// Changed files, all pages.
const files = [];
for (let page = 1; ; page += 1) {
  const result = await api('GET',
    `/repos/${repo}/pulls/${pr.number}/files?per_page=100&page=${page}`);
  if (result.status !== 200 || !Array.isArray(result.data)) {
    await refuse(pr.number, ['could not list the changed files']);
  }
  files.push(...result.data);
  if (result.data.length < 100) break;
}

const { collectionId, errors: pathErrors } = classifyChangedFiles(files);
if (pathErrors.length > 0) {
  await refuse(pr.number, pathErrors);
}

// The submission as data: validate the whole registry from the pull
// request checkout using this trusted copy of the checker.
const registry = loadRegistry(path.resolve(prHeadRoot));
if (registry.errors.length > 0) {
  await refuse(pr.number, registry.errors.slice(0, 10));
}
const entry = registry.index.collections.find(
  (collection) => collection.collectionId === collectionId);
if (!entry) {
  await refuse(pr.number,
    [`listing "${collectionId}" is not in the generated index`]);
}

// Ownership: new collectionId belongs to its author; updates only from the
// owner already recorded on main.
let baseOwner = null;
let baseSubmissionData = null;
const baseSubmission = await api('GET',
  `/repos/${repo}/contents/collections/${collectionId}/submission.json?ref=main`);
if (baseSubmission.status === 200) {
  const parsed = JSON.parse(Buffer.from(
    baseSubmission.data.content, 'base64').toString('utf8'));
  baseOwner = parsed.owner ?? null;
  baseSubmissionData = parsed;
} else if (baseSubmission.status !== 404) {
  await refuse(pr.number, ['could not read the current listing owner']);
}
// Bot-opened submission pull requests carry the issue author's
// identity in the listing owner, already checked by the submit bot
// against the issue author. Human pull requests must match directly.
const botOpened = pr.user.login === 'github-actions[bot]'
  && pr.head.ref.startsWith('submission/');
const ownerErrors = botOpened
  ? ownershipErrors({
    author: entry.owner, baseOwner, submissionOwner: entry.owner,
  })
  : ownershipErrors({
    author: pr.user.login, baseOwner, submissionOwner: entry.owner,
  });
if (ownerErrors.length > 0) {
  await refuse(pr.number, ownerErrors);
}
const versionErrors = updateErrors({
  baseSubmission: baseSubmissionData,
  submission: entry,
});
if (versionErrors.length > 0) {
  await refuse(pr.number, versionErrors);
}

// Release first, merge second: a merged index must never point at a
// release that does not exist. Reuse an identical release left by an
// earlier partial run; refuse a conflicting one.
const tag = releaseTag(collectionId, entry.version);
const assetName = releaseAssetName(collectionId, entry.version);
const zip = registry.zips.get(collectionId);
if (!zip || sha256(zip) !== entry.download.sha256
    || zip.length !== entry.download.sizeBytes) {
  await refuse(pr.number,
    ['generated zip does not match the index hash and size']);
}

let release = await api('GET', `/repos/${repo}/releases/tags/${tag}`);
if (release.status === 404) {
  release = await api('POST', `/repos/${repo}/releases`, {
    tag_name: tag,
    target_commitish: 'main',
    name: `${entry.name} ${entry.version}`,
    body: `Collection file for **${entry.name}** by ${entry.author} `
      + `(@${entry.owner}).\n\n${entry.summary}\n\nListing is not `
      + 'endorsement or verification: this collection is its '
      + "creator's responsibility.",
  });
}
if (release.status !== 200 && release.status !== 201) {
  await refuse(pr.number, [`could not create release ${tag}`]);
}

const existingAsset = (release.data.assets || [])
  .find((asset) => asset.name === assetName);
if (existingAsset) {
  const digestOk = !existingAsset.digest
    || existingAsset.digest === `sha256:${entry.download.sha256}`;
  if (existingAsset.size !== entry.download.sizeBytes || !digestOk) {
    await refuse(pr.number,
      [`release ${tag} already has a different ${assetName}`]);
  }
} else {
  const upload = await fetch(
    `https://uploads.github.com/repos/${repo}/releases/`
    + `${release.data.id}/assets?name=${encodeURIComponent(assetName)}`,
    {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/zip',
        'x-github-api-version': '2022-11-28',
      },
      body: zip,
    });
  if (!upload.ok) {
    await refuse(pr.number,
      [`could not upload ${assetName} to release ${tag}`]);
  }
}

// The ruleset requires the Validate registry check on this commit.
// For bot-opened pull requests the submit bot dispatched that check
// separately; wait for it here so the merge is not rejected.
for (let attempt = 0; attempt < 30; attempt += 1) {
  const checks = await api('GET',
    `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`);
  const validate = (checks.data?.check_runs || [])
    .find((check) => check.name === 'Validate registry');
  if (validate?.status === 'completed'
      && validate.conclusion === 'success') break;
  if (validate?.status === 'completed') {
    await refuse(pr.number, ['Validate registry check did not pass']);
  }
  if (attempt === 29) {
    await refuse(pr.number,
      ['Validate registry check has not completed yet']);
  }
  await new Promise((resolve) => { setTimeout(resolve, 10000); });
}

// Approve and merge, pinned to the validated commit. If the branch
// moved since validation, GitHub rejects the merge and the new commit
// gets its own validation and publish run.
//
// Bot-opened pull requests cannot be approved here: the submit bot
// and this bot are the same github-actions[bot] identity, and GitHub
// refuses self-approval. The ruleset therefore requires zero
// approvals plus code-owner review — listing pull requests (no code
// owner) merge on the checks above, trust-file changes still wait
// for the maintainer. Human-opened listing pull requests still get
// the bot's approval as a visible record.
if (botOpened) {
  await api('POST', `/repos/${repo}/issues/${pr.number}/comments`, {
    body: 'Automated checks passed: registry validation, one listing '
      + 'folder, listing ownership, and release hash. Collection '
      + "contents are the creator's responsibility.",
  });
} else {
  const review = await api('POST', `/repos/${repo}/pulls/${pr.number}/reviews`, {
    event: 'APPROVE',
    body: 'Automated checks passed: registry validation, one listing '
      + 'folder, listing ownership, and release hash. Collection '
      + "contents are the creator's responsibility.",
  });
  if (review.status !== 200) {
    await refuse(pr.number,
      ['could not approve; is "Allow GitHub Actions to create and '
      + 'approve pull requests" enabled?']);
  }
}

const submissionIssue = /Closes\s+#(\d+)/.exec(pr.body || '');
const merge = await api('PUT', `/repos/${repo}/pulls/${pr.number}/merge`, {
  merge_method: 'squash',
  sha: headSha,
  commit_title: `List ${entry.name} ${entry.version} (@${entry.owner})`,
  ...(submissionIssue
    ? { commit_message: `Closes #${submissionIssue[1]}` } : {}),
});
if (merge.status !== 200) {
  await refuse(pr.number,
    ['merge was rejected — the branch may have moved or the index '
    + 'may conflict with a newer listing; update the branch, '
    + 'regenerate, and push again']);
}

// Belt and braces: close the submission issue explicitly, since a
// custom squash commit message can swallow the closing keyword.
// Remove outdated releases of this collection; only the latest
// version stays downloadable.
try {
  const rels = await api('GET',
    `/repos/${repo}/releases?per_page=100`);
  if (Array.isArray(rels.data)) {
    for (const rel of rels.data) {
      if (rel.tag_name?.startsWith(`${collectionId}-v`)
          && rel.tag_name !== tag) {
        await api('DELETE', `/repos/${repo}/releases/${rel.id}`);
        await api('DELETE',
          `/repos/${repo}/git/refs/tags/${rel.tag_name}`);
      }
    }
  }
} catch { /* cleanup only; never block a publish */ }
// Delete the submission branch; merged branches are spent.
if (pr.head?.ref?.startsWith('submission/')) {
  await api('DELETE',
    `/repos/${repo}/git/refs/heads/${pr.head.ref}`);
}
if (submissionIssue) {
  await api('PATCH',
    `/repos/${repo}/issues/${submissionIssue[1]}`,
    { state: 'closed', state_reason: 'completed' });
}
console.log(`Published ${collectionId} ${entry.version}: release ${tag}, `
  + `pull request #${pr.number} merged.`);
