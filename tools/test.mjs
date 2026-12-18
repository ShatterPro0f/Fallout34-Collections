#!/usr/bin/env node
// Checker tests. Run with: node --test tools/test.mjs
// Builds throwaway registries in a temp folder; nothing here touches
// the real listings.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCollectionZip,
  readCollectionZip,
  sha256,
  validateManifest,
  validateRegistry,
  writeGenerated,
} from './lib/registry.mjs';
import {
  classifyChangedFiles,
  ownershipErrors,
  updateErrors,
} from './lib/publish.mjs';
import { parseSubmissionIssue } from './lib/submission.mjs';

// A minimal JPEG header carrying a 464x580 start-of-frame segment; the
// checker reads dimensions from the header, so this is enough for tests.
function fakeJpeg(width = 464, height = 580) {
  const app0 = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof = Buffer.alloc(2 + 2 + 15);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([app0, sof, Buffer.from([0xff, 0xd9])]);
}

function sampleManifest() {
  return {
    info: {
      name: 'Sample Collection',
      author: 'SampleAuthor',
      description: 'A sample collection for checker tests.',
      installInstructions: 'Install the prerequisites first.',
      domainName: 'fallout4',
      gameVersions: ['1.11.240'],
    },
    mods: [
      {
        name: 'Example Armour',
        logicalFileName: 'Example Armour',
        version: '1.0',
        author: 'Someone',
        optional: false,
        domainName: 'fallout3',
        phase: 0,
        source: {
          type: 'nexus',
          url: 'https://www.nexusmods.com/fallout3/mods/12345?tab=files&file_id=67890',
          modId: 12345,
          fileId: 67890,
          updatePolicy: 'exact',
        },
      },
      {
        name: 'Example Sweetrolls',
        logicalFileName: 'Example Sweetrolls',
        version: '1.1',
        author: 'SomeoneElse',
        optional: true,
        domainName: 'fallout4',
        phase: 0,
        source: {
          type: 'nexus',
          url: 'https://www.nexusmods.com/fallout4/mods/54321?tab=files',
          modId: 54321,
          updatePolicy: 'latest',
        },
      },
      {
        name: 'example_external',
        logicalFileName: 'example_external',
        version: '',
        optional: false,
        domainName: 'newvegas',
        phase: 0,
        source: {
          type: 'direct',
          url: 'https://example.com/files/example_external.zip',
          updatePolicy: 'exact',
        },
      },
    ],
    modRules: [],
    plugins: [],
  };
}

function makeRegistry(mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f34-registry-test-'));
  fs.mkdirSync(path.join(root, 'collections', 'sample-collection'),
    { recursive: true });
  const manifest = sampleManifest();
  const submission = {
    collectionId: 'sample-collection',
    owner: 'SampleOwner',
    version: '1.0.0',
    summary: 'A sample collection for checker tests.',
    listedAt: '2026-12-18',
    updatedAt: '2026-12-18',
  };
  let tile = fakeJpeg();
  if (mutate) {
    const result = mutate({ manifest, submission, tile }) || {};
    if (result.tile) tile = result.tile;
  }
  const dir = path.join(root, 'collections', 'sample-collection');
  fs.writeFileSync(path.join(dir, 'submission.json'),
    `${JSON.stringify(submission, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'collection.json'),
    `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'tile.jpg'), tile);
  return root;
}

test('empty registry validates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'f34-registry-test-'));
  fs.mkdirSync(path.join(root, 'collections'));
  const generated = writeGenerated(root);
  assert.deepEqual(generated.errors, []);
  assert.deepEqual(validateRegistry(root).errors, []);
  assert.equal(generated.index.collections.length, 0);
});

test('a well-formed listing generates and validates', () => {
  const root = makeRegistry();
  const generated = writeGenerated(root);
  assert.deepEqual(generated.errors, []);
  assert.equal(generated.index.collections.length, 1);
  const entry = generated.index.collections[0];
  assert.equal(entry.modCount, 3);
  assert.equal(entry.requiredCount, 2);
  assert.equal(entry.recommendedCount, 1);
  assert.match(entry.download.sha256, /^[a-f0-9]{64}$/);
  assert.equal(
    entry.download.url,
    'https://github.com/ShatterPro0f/Fallout34-Collections/releases/'
      + 'download/sample-collection-v1.0.0/sample-collection-1.0.0.zip',
  );
  assert.deepEqual(validateRegistry(root).errors, []);
});

test('collection zip is deterministic and round-trips', () => {
  const manifest = Buffer.from(JSON.stringify(sampleManifest()));
  const tile = fakeJpeg();
  const first = buildCollectionZip(manifest, tile);
  const second = buildCollectionZip(manifest, tile);
  assert.equal(sha256(first), sha256(second));
  const { errors, files } = readCollectionZip(first);
  assert.deepEqual(errors, []);
  assert.deepEqual(files.get('collection.json'), manifest);
  assert.deepEqual(files.get('gameart.jpg'), tile);
});

test('zip with a bundled mod file is refused', () => {
  const manifest = Buffer.from(JSON.stringify(sampleManifest()));
  const zip = buildCollectionZip(manifest, fakeJpeg());
  // Rename gameart.jpg to a plugin name inside the archive (both the
  // local header and the central directory carry the name).
  const tampered = Buffer.from(zip);
  let at = tampered.indexOf('gameart.jpg');
  while (at >= 0) {
    tampered.write('evil.esp   ', at, 'utf8');
    at = tampered.indexOf('gameart.jpg', at + 1);
  }
  const { errors } = readCollectionZip(tampered);
  assert.ok(errors.some((error) => error.includes('unexpected entry')));
});

test('leaked prerequisite is refused', () => {
  const root = makeRegistry(({ manifest }) => {
    manifest.mods[0].source = {
      type: 'nexus',
      url: 'https://www.nexusmods.com/fallout4/mods/42147?tab=files&file_id=407709',
      modId: 42147,
      fileId: 407709,
      updatePolicy: 'exact',
    };
    manifest.mods[0].domainName = 'fallout4';
  });
  const { errors } = writeGenerated(root);
  assert.ok(errors.some((error) => error.includes('prerequisite')));
});

test('markup in the description is refused', () => {
  const manifest = sampleManifest();
  manifest.info.description = 'Nice <script>alert(1)</script> collection';
  const errors = validateManifest(manifest);
  assert.ok(errors.some((error) => error.includes('plain text')));
});

test('duplicate mod entry is refused', () => {
  const manifest = sampleManifest();
  manifest.mods.push({ ...manifest.mods[0] });
  const errors = validateManifest(manifest);
  assert.ok(errors.some((error) => error.includes('duplicates')));
});

test('wrong tile dimensions are refused', () => {
  const root = makeRegistry(() => ({ tile: fakeJpeg(100, 100) }));
  const { errors } = writeGenerated(root);
  assert.ok(errors.some((error) => error.includes('464x580')));
});

test('hand-edited index is refused', () => {
  const root = makeRegistry();
  writeGenerated(root);
  const indexPath = path.join(root, 'index.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  index.collections[0].download.sha256 = '0'.repeat(64);
  fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  const { errors } = validateRegistry(root);
  assert.ok(errors.some((error) => error.includes('does not match')));
});

test('plain http and shortener links are refused', () => {
  const manifest = sampleManifest();
  manifest.mods[2].source.url = 'http://bit.ly/example';
  const errors = validateManifest(manifest);
  assert.ok(errors.some((error) => error.includes('https')));
});


test('publish guardrails accept one listing plus index', () => {
  const files = [
    { filename: 'index.json', status: 'modified' },
    { filename: 'collections/sample/submission.json', status: 'added' },
    { filename: 'collections/sample/collection.json', status: 'added' },
    { filename: 'collections/sample/tile.jpg', status: 'added' },
    { filename: 'collections/sample/detail.json', status: 'added' },
  ];
  const result = classifyChangedFiles(files);
  assert.deepEqual(result.errors, []);
  assert.equal(result.collectionId, 'sample');
});

test('publish guardrails refuse trust files, deletions, two listings', () => {
  const trust = classifyChangedFiles([
    { filename: 'index.json', status: 'modified' },
    { filename: 'tools/publish.mjs', status: 'modified' },
  ]);
  assert.ok(trust.errors.some((e) => e.includes('outside a listing')));
  const deletion = classifyChangedFiles([
    { filename: 'index.json', status: 'modified' },
    { filename: 'collections/sample/tile.jpg', status: 'removed' },
  ]);
  assert.ok(deletion.errors.some((e) => e.includes('deleting')));
  const two = classifyChangedFiles([
    { filename: 'index.json', status: 'modified' },
    { filename: 'collections/one/submission.json', status: 'added' },
    { filename: 'collections/two/submission.json', status: 'added' },
  ]);
  assert.ok(two.errors.some((e) => e.includes('exactly one')));
});

test('ownership guardrails block hijack and transfer', () => {
  assert.deepEqual(ownershipErrors({
    author: 'Maya', baseOwner: null, submissionOwner: 'maya',
  }), []);
  assert.ok(ownershipErrors({
    author: 'Mallory', baseOwner: 'Maya', submissionOwner: 'Mallory',
  }).length > 0);
  assert.ok(ownershipErrors({
    author: 'Maya', baseOwner: 'Maya', submissionOwner: 'SomeoneElse',
  }).length > 0);
  assert.ok(ownershipErrors({
    author: 'Mallory', baseOwner: null, submissionOwner: 'Maya',
  }).length > 0);
});


test('update guardrails require a version bump and stable listedAt', () => {
  const base = { version: '1.2.0', listedAt: '2026-12-18' };
  assert.deepEqual(updateErrors({
    baseSubmission: base,
    submission: { version: '1.3.0', listedAt: '2026-12-18' },
  }), []);
  assert.ok(updateErrors({
    baseSubmission: base,
    submission: { version: '1.2.0', listedAt: '2026-12-18' },
  }).length > 0);
  assert.ok(updateErrors({
    baseSubmission: base,
    submission: { version: '2.0.0', listedAt: '2027-01-01' },
  }).length > 0);
  assert.deepEqual(updateErrors({
    baseSubmission: null,
    submission: { version: '1.0.0', listedAt: '2026-12-18' },
  }), []);
});


test('zip-only issue form parses and rejects file-host links', () => {
  const body = [
    '### Suggested collectionId', '', 'my-collection', '',
    '### Collection version', '', '1.0.0', '',
    '### Collection summary', '', 'A summary.', '',
    '### Content notes (optional)', '', 'Needs all DLC; Adult mods', '',
    '### Exported collection zip', '',
    '[x.zip](https://github.com/user-attachments/files/1/x.zip)',
  ].join('\n');
  const parsed = parseSubmissionIssue(body);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.collectionId, 'my-collection');
  assert.deepEqual(parsed.contentNotes, ['Needs all DLC', 'Adult mods']);
  const bad = parseSubmissionIssue(
    body.replace('https://github.com/user-attachments/files/1/x.zip',
      'https://example.com/x.zip'));
  assert.ok(bad.errors.some((e) => e.includes('attach')));
});

test('per-mod fileSize validates and totals reach index/detail', () => {
  const root = makeRegistry(({ manifest }) => {
    manifest.mods[0].fileSize = 104857600;
    manifest.mods[1].fileSize = 5242880;
  });
  const { errors, index, details } = writeGenerated(root);
  assert.deepEqual(errors, []);
  const entry = index.collections[0];
  assert.equal(entry.modsSizeBytes, 110100480);
  assert.equal(entry.modsSizeKnownCount, 2);
  const detail = [...details.values()][0];
  assert.equal(detail.modsSizeBytes, 110100480);
  assert.equal(detail.mods[0].fileSize, 104857600);
  const bad = sampleManifest();
  bad.mods[0].fileSize = -1;
  assert.ok(validateManifest(bad)
    .some((error) => error.includes('fileSize')));
});
