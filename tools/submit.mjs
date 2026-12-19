#!/usr/bin/env node
// Zip-only submission bot. A creator drops their exported collection
// zip into the issue form and clicks submit — or uses the extension
// Upload action, which stages the zip on their own fork and opens
// the same issue shape; this script does the
// rest on our side: download the zip, inspect it, create or
// update the listing files, regenerate the index, validate the whole
// registry, enforce ownership and version rules, and create the
// release. The workflow then commits the listing to main and closes
// the issue. Nothing runs on the creator's machine.
//
// Runs inside GitHub Actions with the issue event. For local testing,
// SUBMIT_ZIP_PATH points at a zip file instead of downloading.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_ZIP_BYTES,
  escapeMarkdown,
  loadRegistry,
  readCollectionZip,
  releaseAssetName,
  releaseTag,
  sha256,
  singleLine,
  validateManifest,
  validateSubmission,
  validateTile,
  writeGenerated,
} from './lib/registry.mjs';
import { ownershipErrors, updateErrors } from './lib/publish.mjs';
import { parseSubmissionIssue, resolveCollectionId } from './lib/submission.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const token = process.env.GH_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
const event = JSON.parse(
  fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const issue = event.issue;
const author = issue.user.login;

async function comment(body) {
  if (!token || !repo) return;
  await fetch(`https://api.github.com/repos/${repo}/issues/`
    + `${issue.number}/comments`, {
    method: 'POST',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(30000),
  });
}

async function closeIssue() {
  if (!token || !repo) return;
  await fetch(`https://api.github.com/repos/${repo}/issues/`
    + `${issue.number}`, {
    method: 'PATCH',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-github-api-version': '2022-11-28',
    },
    body: JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
    signal: AbortSignal.timeout(30000),
  });
}

// If this run created a release (or uploaded an asset to one) and
// then fails, remove what it created so a refused submission leaves
// no orphan download behind. Resubmitting recreates it.
let orphanCleanup = null;

async function fail(errors) {
  let cleanupNote = '';
  if (orphanCleanup) {
    const cleanup = orphanCleanup;
    orphanCleanup = null;
    try {
      cleanupNote = await cleanup();
    } catch { /* best effort; the refusal still stands */ }
  }
  const list = errors
    .map((error) => `- ${escapeMarkdown(error)}`).join('\n');
  await comment('Automatic submission stopped here:\n\n' + list
    + (cleanupNote ? `\n\n${cleanupNote}` : '')
    + '\n\nFix the form or the export and open a new submission; '
    + 'nothing was listed. This issue is closed automatically; '
    + 'the reasons above stay visible here.');
  await closeIssue();
  console.error(`Submission refused: ${errors.join('; ')}`);
  process.exit(1);
}

const parsed = parseSubmissionIssue(issue.body, author);
if (parsed.errors.length > 0) await fail(parsed.errors);

// Download exactly the submitted zip (issue attachment, or the
// staging asset on the author's own fork), capped while streaming: the
// size limit is enforced as bytes arrive, never after buffering an
// unbounded response, and the download times out instead of hanging
// the workflow.
let zipBuffer;
if (process.env.SUBMIT_ZIP_PATH) {
  if (fs.statSync(process.env.SUBMIT_ZIP_PATH).size > MAX_ZIP_BYTES) {
    await fail([`zip is larger than ${MAX_ZIP_BYTES} bytes`]);
  }
  zipBuffer = fs.readFileSync(process.env.SUBMIT_ZIP_PATH);
} else {
  let response;
  try {
    response = await fetch(parsed.zipUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    await fail(['could not download the submitted zip']);
  }
  if (!response.ok || !response.body) {
    await fail(['could not download the submitted zip']);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_ZIP_BYTES) {
    await fail([`zip is larger than ${MAX_ZIP_BYTES} bytes`]);
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > MAX_ZIP_BYTES) {
        await fail([`zip is larger than ${MAX_ZIP_BYTES} bytes`]);
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error?.code === 'SUBMISSION_REFUSED') throw error;
    await fail(['could not download the submitted zip']);
  }
  zipBuffer = Buffer.concat(chunks);
}

const { errors: zipErrors, files } = readCollectionZip(zipBuffer);
const errors = [...zipErrors];
let manifest = null;
if (files.has('collection.json')) {
  try {
    manifest = JSON.parse(files.get('collection.json').toString('utf8'));
    errors.push(...validateManifest(manifest));
  } catch (error) {
    errors.push(`collection.json is not valid JSON: ${error.message}`);
  }
}
if (files.has('gameart.jpg')) {
  errors.push(...validateTile(files.get('gameart.jpg')));
}
if (errors.length > 0) await fail(errors);

// Identity: stamped collectionId in the zip first, then the author's
// existing listing with the same name, then a derived collectionId. The
// creator never has to remember or type a collection ID.
const existing = [];
const collectionsDir = path.join(root, 'collections');
if (fs.existsSync(collectionsDir)) {
  for (const entry of fs.readdirSync(collectionsDir,
    { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const sub = JSON.parse(fs.readFileSync(path.join(
        collectionsDir, entry.name, 'submission.json'), 'utf8'));
      const man = JSON.parse(fs.readFileSync(path.join(
        collectionsDir, entry.name, 'collection.json'), 'utf8'));
      existing.push({
        collectionId: entry.name, owner: sub.owner, name: man.info.name,
      });
    } catch { /* incomplete folder; checker reports it elsewhere */ }
  }
}
const resolved = resolveCollectionId({
  stampedCollectionId: manifest.fallout34?.registry?.collectionId,
  existing,
});
if (resolved.errors.length > 0) await fail(resolved.errors);
parsed.collectionId = resolved.collectionId;

// Existing listing? Ownership and version rules apply exactly as in
// the publish bot. The owner is the issue author, never a typed name.
const dir = path.join(root, 'collections', parsed.collectionId);
const today = new Date().toISOString().slice(0, 10);
let baseSubmission = null;
const basePath = path.join(dir, 'submission.json');
if (fs.existsSync(basePath)) {
  baseSubmission = JSON.parse(fs.readFileSync(basePath, 'utf8'));
}
const submission = {
  collectionId: parsed.collectionId,
  owner: author,
  version: parsed.version,
  summary: singleLine(parsed.summary
    || manifest.fallout34?.summary
    || String(manifest.info.description).split(/(?<=[.!?])\s/)[0])
    .slice(0, 280),
  listedAt: baseSubmission?.listedAt || today,
  updatedAt: today,
};
if (parsed.contentNotes.length > 0) {
  submission.contentNotes = parsed.contentNotes.map(singleLine);
}
// Name continuity: the stamped ID is public, so anyone can copy it
// into their own zip. The owning-account check already refuses
// other accounts; this second lock refuses an update whose
// collection name does not match the listing it claims to update,
// unless the creator explicitly confirms a rename on the form.
const nameErrors = [];
if (baseSubmission) {
  try {
    const baseManifest = JSON.parse(fs.readFileSync(
      path.join(dir, 'collection.json'), 'utf8'));
    const normalize = (name) => String(name).trim().toLowerCase()
      .replace(/\s+/g, ' ');
    if (normalize(baseManifest.info.name)
        !== normalize(manifest.info.name) && !parsed.renamed) {
      nameErrors.push(`this updates "${baseManifest.info.name}" but `
        + `the zip is named "${manifest.info.name}"; if you renamed `
        + 'the collection, tick the rename confirmation on the form');
    }
  } catch { /* unreadable base manifest; checker reports it */ }
}
const guardrailErrors = [
  ...nameErrors,
  ...validateSubmission(parsed.collectionId, submission),
  ...ownershipErrors({
    author,
    baseOwner: baseSubmission?.owner ?? null,
    submissionOwner: submission.owner,
  }),
  ...updateErrors({ baseSubmission, submission }),
];
if (guardrailErrors.length > 0) await fail(guardrailErrors);

// Create the listing files and regenerate the index on our side.
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'submission.json'),
  `${JSON.stringify(submission, null, 2)}\n`);
fs.writeFileSync(path.join(dir, 'collection.json'),
  files.get('collection.json'));
fs.writeFileSync(path.join(dir, 'tile.jpg'), files.get('gameart.jpg'));

const generated = writeGenerated(root);
if (generated.errors.length > 0) await fail(generated.errors);
const registry = loadRegistry(root);
if (registry.errors.length > 0) await fail(registry.errors);
const entry = registry.index.collections.find(
  (collection) => collection.collectionId === parsed.collectionId);
const zip = registry.zips.get(parsed.collectionId);
if (!entry || !zip || sha256(zip) !== entry.download.sha256) {
  await fail(['generated zip does not match the index hash']);
}

// Release before the workflow opens the listing pull request, so
// the index never points at a missing download. Reuse an identical
// earlier release; refuse a conflicting one. A reused asset must be
// byte-identical to the generated zip — size alone is not proof —
// so check its reported digest, or download it (capped) and hash
// it when the API reports none.
if (token && repo && !process.env.SUBMIT_ZIP_PATH) {
  const tag = releaseTag(parsed.collectionId, entry.version);
  const assetName = releaseAssetName(parsed.collectionId, entry.version);
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
  };
  const apiFetch = (url, options = {}) => fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
    signal: AbortSignal.timeout(60000),
  });
  let release = await apiFetch(
    `https://api.github.com/repos/${repo}/releases/tags/`
    + `${encodeURIComponent(tag)}`);
  let createdRelease = false;
  if (release.status === 404) {
    release = await apiFetch(
      `https://api.github.com/repos/${repo}/releases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tag_name: tag,
          target_commitish: 'main',
          name: `${singleLine(entry.name)} ${entry.version}`,
          body: `Collection file for **${escapeMarkdown(entry.name)}** by `
            + `${escapeMarkdown(entry.author)} (@${entry.owner}).\n\n`
            + `${escapeMarkdown(entry.summary)}`
            + '\n\nListing is not endorsement or verification: this '
            + "collection is its creator's responsibility.",
        }),
      });
    createdRelease = release.status === 201;
  }
  if (!release.ok) await fail([`could not create release ${tag}`]);
  const releaseData = await release.json();
  if (createdRelease) {
    orphanCleanup = async () => {
      await apiFetch(
        `https://api.github.com/repos/${repo}/releases/${releaseData.id}`,
        { method: 'DELETE' });
      await apiFetch(
        `https://api.github.com/repos/${repo}/git/refs/tags/`
        + `${encodeURIComponent(tag)}`,
        { method: 'DELETE' });
      return `Release ${escapeMarkdown(tag)}, created by this run, `
        + 'was removed again; resubmitting recreates it.';
    };
  }
  const existing = (releaseData.assets || [])
    .find((asset) => asset.name === assetName);
  if (existing) {
    let digestOk = existing.digest
      ? existing.digest === `sha256:${entry.download.sha256}`
      : false;
    if (!existing.digest
        && existing.size === entry.download.sizeBytes) {
      const download = await apiFetch(
        `https://api.github.com/repos/${repo}/releases/assets/`
        + `${existing.id}`,
        { headers: { accept: 'application/octet-stream' } });
      if (download.ok && download.body) {
        const chunks = [];
        let total = 0;
        for await (const chunk of download.body) {
          total += chunk.length;
          if (total > entry.download.sizeBytes) break;
          chunks.push(chunk);
        }
        const downloaded = Buffer.concat(chunks);
        digestOk = total === entry.download.sizeBytes
          && sha256(downloaded) === entry.download.sha256;
      }
    }
    if (existing.size !== entry.download.sizeBytes || !digestOk) {
      await fail([`release ${tag} already has a different ${assetName}`]);
    }
  } else {
    const upload = await apiFetch(
      `https://uploads.github.com/repos/${repo}/releases/`
      + `${releaseData.id}/assets?name=${encodeURIComponent(assetName)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: zip,
      });
    if (!upload.ok) await fail([`could not upload ${assetName}`]);
    if (!createdRelease) {
      const uploaded = await upload.json().catch(() => null);
      if (uploaded?.id) {
        const assetId = uploaded.id;
        orphanCleanup = async () => {
          await apiFetch(
            `https://api.github.com/repos/${repo}/releases/assets/`
            + `${assetId}`,
            { method: 'DELETE' });
          return `Asset ${escapeMarkdown(assetName)}, uploaded by `
            + 'this run, was removed again; resubmitting recreates it.';
        };
      }
    }
  }
}

if (process.env.GITHUB_OUTPUT) {
  // Line-oriented sink: every value is collapsed to one line first,
  // so a name can never inject extra workflow outputs.
  fs.appendFileSync(process.env.GITHUB_OUTPUT,
    `collectionId=${singleLine(parsed.collectionId)}\n`
    + `version=${singleLine(entry.version)}\n`
    + `name=${singleLine(entry.name)}\n`);
}
console.log(`Prepared ${parsed.collectionId} ${entry.version} by @${author}: `
  + 'listing files and index generated, registry validates, '
  + 'release ready. The workflow commits and closes the issue.');
