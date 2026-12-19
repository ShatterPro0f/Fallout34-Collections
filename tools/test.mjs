#!/usr/bin/env node
// Checker tests. Run with: node --test tools/test.mjs
// Builds throwaway registries in a temp folder; nothing here touches
// the real listings.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  buildCollectionZip,
  escapeMarkdown,
  isOutdatedReleaseTag,
  nexusIdentityFromUrl,
  parseReleaseTag,
  readCollectionZip,
  sha256,
  singleLine,
  validateManifest,
  validateRegistry,
  validateTile,
  writeGenerated,
} from './lib/registry.mjs';
import {
  botSubmissionIssue,
  classifyChangedFiles,
  isBotSubmissionPr,
  ownershipErrors,
  updateErrors,
  validateCheckState,
} from './lib/publish.mjs';
import { parseSubmissionIssue } from './lib/submission.mjs';

// A minimal JPEG carrying a 464x580 start-of-frame segment, a scan
// segment with a little entropy data (including an escaped 0xff00
// and a restart marker), and the end-of-image marker. The checker
// walks the whole structure, so the fixture must be complete.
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
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
  ]);
  const entropy = Buffer.from([
    0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78,
  ]);
  return Buffer.concat(
    [app0, sof, sos, entropy, Buffer.from([0xff, 0xd9])]);
}


function requireZlib() {
  return zlib;
}

// Hand-built zip for hostile fixtures: entries carry caller-chosen
// (possibly lying) declared sizes. CRCs are zero, which the reader
// also rejects, but the size checks fire first.
function makeDeflatedZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const declared = entry.declared ?? entry.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, entry.data);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(entry.method, 10);
    header.writeUInt32LE(entry.data.length, 20);
    header.writeUInt32LE(declared, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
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

test('hand-edited detail is refused byte-for-byte', () => {
  const root = makeRegistry();
  writeGenerated(root);
  const detailPath = path.join(
    root, 'collections', 'sample-collection', 'detail.json');
  const detail = JSON.parse(fs.readFileSync(detailPath, 'utf8'));
  detail.mods[0].name = 'Swapped Mod';
  fs.writeFileSync(detailPath, `${JSON.stringify(detail, null, 2)}\n`);
  const { errors } = validateRegistry(root);
  assert.ok(errors.some((error) => error.includes('detail.json')
    && error.includes('does not match')));
});

test('zip bomb declared small, inflated huge, is refused', () => {
  // A deflated collection.json whose header declares a small size
  // but whose stream expands far past the manifest cap. The reader
  // must stop at the cap, not allocate the full expansion.
  const zlib = requireZlib();
  const huge = Buffer.alloc(8 * 1024 * 1024, 0x61);
  const compressed = zlib.deflateRawSync(huge);
  const zip = buildCollectionZip(
    Buffer.from(JSON.stringify(sampleManifest())), fakeJpeg());
  // Splice the bomb in as collection.json: rebuild a one-entry zip
  // by hand using the deterministic builder's layout is complex, so
  // instead patch a deflated entry built here.
  const bomb = makeDeflatedZip([
    { name: 'collection.json', data: compressed, declared: 100, method: 8 },
    { name: 'gameart.jpg', data: fakeJpeg(), declared: null, method: 0 },
  ]);
  void zip;
  const { errors, files } = readCollectionZip(bomb);
  assert.ok(errors.length > 0);
  assert.ok(!files.has('collection.json'));
});

test('zip entry whose actual size lies about its header is refused', () => {
  const zlib = requireZlib();
  const data = Buffer.from(JSON.stringify(sampleManifest()));
  const bomb = makeDeflatedZip([
    {
      name: 'collection.json',
      data: zlib.deflateRawSync(data),
      declared: data.length - 10,
      method: 8,
    },
    { name: 'gameart.jpg', data: fakeJpeg(), declared: null, method: 0 },
  ]);
  const { errors, files } = readCollectionZip(bomb);
  assert.ok(errors.some((error) => error.includes('size does not match')));
  assert.ok(!files.has('collection.json'));
});

test('zip with trailing data after the central directory is refused', () => {
  const zip = buildCollectionZip(
    Buffer.from(JSON.stringify(sampleManifest())), fakeJpeg());
  const tampered = Buffer.concat([zip, Buffer.from('trailing')]);
  const { errors } = readCollectionZip(tampered);
  assert.ok(errors.some((error) => error.includes('trailing')));
});

test('prerequisite via external Nexus URL is refused, any domain label', () => {
  for (const url of [
    'https://www.nexusmods.com/fallout4/mods/42147?tab=files',
    'https://nexusmods.com/fallout4/mods/42147',
    'https://www.nexusmods.com/newvegas/mods/42147',
  ]) {
    const manifest = sampleManifest();
    manifest.mods[2].source = { type: 'direct', url };
    manifest.mods[2].name = 'Totally Innocent Mod';
    manifest.mods[2].logicalFileName = 'innocent';
    const errors = validateManifest(manifest);
    assert.ok(errors.some((error) => error.includes('prerequisite')), url);
  }
  assert.deepEqual(
    nexusIdentityFromUrl('https://www.nexusmods.com/falloutnv/mods/123'),
    { domainName: 'newvegas', modId: 123 });
  assert.equal(
    nexusIdentityFromUrl('https://example.com/fallout4/mods/42147'), null);
});

test('prerequisite and base names match compacted and contained', () => {
  for (const name of [
    'The Fallout-4 Script Extender!',
    'Fallout4ScriptExtender',
    'x_F4SE_x',
    'Buffout4 NG',
    'My Address Library copy',
    'Fallout 34 Base',
    'The Fallout34 base mod',
    'Fallout34.esm',
  ]) {
    const manifest = sampleManifest();
    manifest.mods[2].name = name;
    manifest.mods[2].logicalFileName = 'innocent';
    const errors = validateManifest(manifest);
    assert.ok(errors.some((error) => error.includes('prerequisite')
      || error.includes('base mod')), name);
  }
});

test('unknown fields are refused at every level', () => {
  const cases = [
    (m) => { m.smuggled = {}; },
    (m) => { m.info.smuggled = 'x'; },
    (m) => { m.mods[0].smuggled = 'x'; },
    (m) => { m.mods[0].source.smuggled = 'x'; },
    (m) => { m.mods[2].source.modId = 42147; },
    (m) => { m.fallout34 = { version: 1, smuggled: true }; },
    (m) => { m.fallout34 = { version: 1, wizard: { smuggled: true } }; },
    (m) => { m.collectionConfig = { smuggled: true }; },
    (m) => { m.pluginRules = { smuggled: [] }; },
  ];
  for (const mutate of cases) {
    const manifest = sampleManifest();
    mutate(manifest);
    const errors = validateManifest(manifest);
    assert.ok(errors.some((error) => error.includes('unknown field')),
      JSON.stringify(errors));
  }
});

test('plugins and modRules are shape- and text-checked', () => {
  const manifest = sampleManifest();
  manifest.plugins = [{ name: '../evil.esp', enabled: true }];
  assert.ok(validateManifest(manifest)
    .some((error) => error.includes('bare .esp')));
  const manifest2 = sampleManifest();
  manifest2.fallout34 = {
    version: 1,
    plugins: [{ name: 'Good.esp', enabled: true, smuggled: 1 }],
  };
  assert.ok(validateManifest(manifest2)
    .some((error) => error.includes('unknown field')));
  const manifest3 = sampleManifest();
  manifest3.modRules = [{
    type: 'after',
    source: { description: 'Example Armour', gameId: 'fallout3' },
    reference: {
      description: 'Sneaky',
      gameId: 'fallout4',
      repo: { repository: 'nexus', gameId: 'fallout4', modId: '42147' },
    },
  }];
  assert.ok(validateManifest(manifest3)
    .some((error) => error.includes('prerequisite')));
  const manifest4 = sampleManifest();
  manifest4.modRules = [{
    type: 'after',
    source: { description: '<script>x</script>', gameId: 'fallout3' },
    reference: { description: 'Example', gameId: 'fallout3' },
  }];
  assert.ok(validateManifest(manifest4)
    .some((error) => error.includes('plain text')));
  const good = sampleManifest();
  good.plugins = [{ name: 'Example.esp', enabled: true }];
  good.modRules = [{
    type: 'after',
    source: {
      description: 'Example Armour',
      gameId: 'fallout3',
      repo: {
        repository: 'nexus', gameId: 'fallout3',
        modId: '12345', fileId: '67890',
      },
    },
    reference: { description: 'Example Sweetrolls', gameId: 'fallout4' },
  }];
  good.pluginRules = { plugins: [], groups: [] };
  good.collectionConfig = {
    recommendNewProfile: true, referenceTagScheme: 'v1',
  };
  good.fallout34 = {
    version: 1,
    runtimeKey: 'NG',
    registry: { collectionId: 'f34-abcdefghijkl' },
    summary: 'A summary.',
    plugins: [{ name: 'Example.esp', enabled: false }],
    wizard: { carryLoadOrder: true, instructionsTemplate: 'custom' },
  };
  assert.deepEqual(validateManifest(good), []);
});

test('control characters and line breaks in single-line fields refused', () => {
  for (const mutate of [
    (m) => { m.info.name = 'Name\n## Injected heading'; },
    (m) => { m.info.author = 'Author\r\n@everyone'; },
    (m) => { m.mods[0].name = 'Mod\u0007Name'; },
    (m) => { m.info.name = 'Name\u202eevil'; },
    (m) => { m.fallout34 = { version: 1, summary: 'two\nlines' }; },
  ]) {
    const manifest = sampleManifest();
    mutate(manifest);
    const errors = validateManifest(manifest);
    assert.ok(errors.some((error) => error.includes('single line')
      || error.includes('control characters')), JSON.stringify(errors));
  }
  // Long text may still carry newlines.
  const manifest = sampleManifest();
  manifest.info.description = 'First paragraph.\n\nSecond paragraph.';
  assert.deepEqual(validateManifest(manifest), []);
});

test('markdown escaping and single-line collapsing', () => {
  assert.equal(
    escapeMarkdown('**bold** @everyone [x](https://example.com)'),
    '\\*\\*bold\\*\\* @\u200beveryone \\[x\\]\\(https://example\\.com\\)');
  assert.equal(singleLine('a\nb\r\nc\u0007d'), 'a b c d');
});

test('URL length, port, and file_id cross-checks', () => {
  const long = sampleManifest();
  long.mods[2].source.url = `https://example.com/${'a'.repeat(2100)}`;
  assert.ok(validateManifest(long)
    .some((error) => error.includes('at most')));
  const port = sampleManifest();
  port.mods[2].source.url = 'https://example.com:8443/file.zip';
  assert.ok(validateManifest(port)
    .some((error) => error.includes('non-standard port')));
  const mismatch = sampleManifest();
  mismatch.mods[0].source.url =
    'https://www.nexusmods.com/fallout3/mods/12345?tab=files&file_id=99999';
  assert.ok(validateManifest(mismatch)
    .some((error) => error.includes('file_id does not match')));
  const orphan = sampleManifest();
  delete orphan.mods[0].source.fileId;
  orphan.mods[0].source.updatePolicy = 'latest';
  assert.ok(validateManifest(orphan)
    .some((error) => error.includes('file_id does not match')));
  const repeated = sampleManifest();
  repeated.mods[0].source.url =
    'https://www.nexusmods.com/fallout3/mods/12345?file_id=67890&file_id=67890';
  assert.ok(validateManifest(repeated)
    .some((error) => error.includes('repeats file_id')));
});

test('tile trailing data and metadata segments are refused', () => {
  const tile = fakeJpeg();
  assert.deepEqual(validateTile(tile), []);
  assert.ok(validateTile(Buffer.concat([tile, Buffer.from('MZ')]))
    .some((error) => error.includes('trailing data')));
  const exif = Buffer.from([
    0xff, 0xe1, 0x00, 0x10,
    ...Buffer.from('Exif\0\0abcdefgh'),
  ]);
  const withExif = Buffer.concat(
    [tile.subarray(0, 2), exif, tile.subarray(2)]);
  assert.ok(validateTile(withExif)
    .some((error) => error.includes('APP1')));
  const comment = Buffer.from([0xff, 0xfe, 0x00, 0x05, 0x61, 0x62, 0x63]);
  const withComment = Buffer.concat(
    [tile.subarray(0, 2), comment, tile.subarray(2)]);
  assert.ok(validateTile(withComment)
    .some((error) => error.includes('comment segment')));
  assert.ok(validateTile(tile.subarray(0, tile.length - 2))
    .some((error) => error.includes('truncated')));
});

test('release tag parsing is exact at the version boundary', () => {
  assert.equal(parseReleaseTag('test-v1.0.0', 'test'), '1.0.0');
  assert.equal(parseReleaseTag('test-v2-v1.0.0', 'test'), null);
  assert.equal(parseReleaseTag('test-v2-v1.0.0', 'test-v2'), '1.0.0');
  assert.equal(parseReleaseTag('test-v1.0', 'test'), null);
  assert.equal(parseReleaseTag('test-v1.0.0+build', 'test'), '1.0.0+build');
  assert.equal(isOutdatedReleaseTag('test-v1.0.0', 'test', 'test-v2.0.0'), true);
  assert.equal(isOutdatedReleaseTag('test-v2.0.0', 'test', 'test-v2.0.0'), false);
  assert.equal(
    isOutdatedReleaseTag('test-v2-v1.0.0', 'test', 'test-v2.0.0'), false);
});

test('attachment URL must match the whole attachment shape', () => {
  const bodyFor = (url) => [
    '### Collection version', '', '1.0.0', '',
    '### Exported collection zip', '', `[x.zip](${url})`,
  ].join('\n');
  const good = parseSubmissionIssue(bodyFor(
    'https://github.com/user-attachments/files/12345/My.Collection.zip'));
  assert.deepEqual(good.errors, []);
  for (const url of [
    'https://github.com/user-attachments/files/12345/../../evil.zip',
    'https://github.com/user-attachments/files/12345/x.zip?download=1',
    'https://github.com/user-attachments/files/12345/x.zip#frag',
    'https://github.com/user-attachments/files/abc/x.zip',
    'https://github.com/user-attachments/files/12345/x%2ezip',
    'https://github.com/user-attachments/files/12345/x.exe',
    'https://github.com/user-attachments/assets/12345/x.zip',
  ]) {
    const parsed = parseSubmissionIssue(bodyFor(url));
    assert.ok(parsed.errors.length > 0, url);
    assert.equal(parsed.zipUrl, null, url);
  }
});

test('staging release zip accepted only on the author fork', () => {
  const bodyFor = (url) => [
    '### Collection version', '', '1.0.0', '',
    '### Exported collection zip', '', url,
  ].join('\n');
  const staged = 'https://github.com/Creator/Fallout34-Collections'
    + '/releases/download/f34-upload-f34-abcdefghijkl-ab12cd34/'
    + 'My-Collection.zip';
  const good = parseSubmissionIssue(bodyFor(staged), 'creator');
  assert.deepEqual(good.errors, []);
  assert.equal(good.zipUrl, staged);
  for (const [url, author] of [
    // Someone else's fork: identity must be the issue author.
    [staged, 'Mallory'],
    // No author known: staging route cannot be verified.
    [staged, undefined],
    // Wrong repository name.
    [staged.replace('Fallout34-Collections', 'Other-Repo'), 'Creator'],
    // Tag without the staging prefix.
    [staged.replace('f34-upload-', 'release-'), 'Creator'],
    // Extra path segment / query / traversal shapes.
    [`${staged}/extra`, 'Creator'],
    [`${staged}?download=1`, 'Creator'],
    [staged.replace('My-Collection.zip', '..zip'), 'Creator'],
    [staged.replace('My-Collection.zip', 'My-Collection.exe'), 'Creator'],
  ]) {
    const parsed = parseSubmissionIssue(bodyFor(url), author);
    assert.ok(parsed.errors.length > 0, url);
    assert.equal(parsed.zipUrl, null, url);
  }
  // Attachment plus staging link is two zips: refused.
  const both = parseSubmissionIssue(bodyFor(
    'https://github.com/user-attachments/files/12345/My.zip\n'
    + staged), 'Creator');
  assert.ok(both.errors.some(
    (error) => error.includes('exactly one')), both.errors.join('; '));
});

test('validate check identity requires GitHub Actions app and exact sha', () => {
  const sha = 'a'.repeat(40);
  const run = (overrides) => ({
    name: 'Validate registry',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'github-actions' },
    ...overrides,
  });
  assert.equal(validateCheckState([run({})], sha), 'success');
  assert.equal(
    validateCheckState([run({ app: { slug: 'evil-app' } })], sha),
    'missing');
  assert.equal(
    validateCheckState([run({ head_sha: 'b'.repeat(40) })], sha),
    'missing');
  assert.equal(
    validateCheckState([run({ conclusion: 'failure' })], sha), 'failed');
  assert.equal(
    validateCheckState([
      run({ conclusion: 'failure' }),
      run({ status: 'in_progress', conclusion: null }),
    ], sha),
    'pending');
  assert.equal(validateCheckState([], sha), 'missing');
});

test('only bot submission PRs close their bound issue', () => {
  const repo = 'ShatterPro0f/Fallout34-Collections';
  const botPr = {
    user: { login: 'github-actions[bot]' },
    head: {
      ref: 'submission/sample-collection-42',
      repo: { full_name: repo },
    },
    body: 'Zip-only submission from #42 by @Maya. Closes #42.',
  };
  assert.equal(isBotSubmissionPr(botPr, repo), true);
  assert.equal(botSubmissionIssue(botPr, repo, 'sample-collection'), 42);
  // Human PR mentioning Closes closes nothing through the bot.
  const humanPr = {
    ...botPr,
    user: { login: 'Mallory' },
    head: { ref: 'feature', repo: { full_name: 'Mallory/fork' } },
    body: 'Closes #42.',
  };
  assert.equal(botSubmissionIssue(humanPr, repo, 'sample-collection'), null);
  // Fork branch with a submission-shaped name is not the bot's.
  const forkPr = {
    ...botPr,
    head: {
      ref: 'submission/sample-collection-42',
      repo: { full_name: 'Mallory/Fallout34-Collections' },
    },
  };
  assert.equal(isBotSubmissionPr(forkPr, repo), false);
  assert.equal(botSubmissionIssue(forkPr, repo, 'sample-collection'), null);
  // Branch, body, and collection must all agree.
  const mismatched = { ...botPr, body: 'Closes #7.' };
  assert.equal(
    botSubmissionIssue(mismatched, repo, 'sample-collection'), null);
  assert.equal(botSubmissionIssue(botPr, repo, 'other-collection'), null);
});
