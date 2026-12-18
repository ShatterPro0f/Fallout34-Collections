#!/usr/bin/env node
// Turns an exported collection zip into a listing folder, the way a
// maintainer handles a submission that arrived through the issue form.
//
//   node tools/import-zip.mjs <collection.zip> --collectionId <collection-id> \
//     --owner <github-username> --version <x.y.z> \
//     --summary "<one or two sentences>" \
//     [--date YYYY-MM-DD] [--content-note "<note>"]...
//
// The zip is inspected, never trusted: it must contain exactly
// collection.json and gameart.jpg, the manifest must pass the same
// checks CI runs, and the art must be a 464x580 JPEG. On success the
// listing folder is created and the generated files are refreshed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readCollectionZip,
  validateManifest,
  validateSubmission,
  validateTile,
  writeGenerated,
} from './lib/registry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const zipPath = args[0];
const options = { contentNotes: [] };
for (let i = 1; i < args.length; i += 1) {
  const flag = args[i];
  const value = args[i + 1];
  if (!value) {
    console.error(`Missing value for ${flag}`);
    process.exit(2);
  }
  if (flag === '--collectionId') options.collectionId = value;
  else if (flag === '--owner') options.owner = value;
  else if (flag === '--version') options.version = value;
  else if (flag === '--summary') options.summary = value;
  else if (flag === '--date') options.date = value;
  else if (flag === '--content-note') options.contentNotes.push(value);
  else {
    console.error(`Unknown argument: ${flag}`);
    process.exit(2);
  }
  i += 1;
}

if (!zipPath || !options.collectionId || !options.owner || !options.version || !options.summary) {
  console.error(
    'Usage: node tools/import-zip.mjs <collection.zip> --collectionId <collection-id> '
    + '--owner <github-username> --version <x.y.z> '
    + '--summary "<summary>" [--date YYYY-MM-DD] '
    + '[--content-note "<note>"]...',
  );
  process.exit(2);
}

const date = options.date || new Date().toISOString().slice(0, 10);
const submission = {
  collectionId: options.collectionId,
  owner: options.owner,
  version: options.version,
  summary: options.summary,
  listedAt: date,
  updatedAt: date,
};
if (options.contentNotes.length > 0) {
  submission.contentNotes = options.contentNotes;
}

const errors = [...validateSubmission(options.collectionId, submission)];

let zipBuffer;
try {
  zipBuffer = fs.readFileSync(path.resolve(zipPath));
} catch (error) {
  console.error(`Cannot read ${zipPath}: ${error.message}`);
  process.exit(1);
}
const { errors: zipErrors, files } = readCollectionZip(zipBuffer);
errors.push(...zipErrors);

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

const dir = path.join(root, 'collections', options.collectionId);
if (fs.existsSync(dir)) {
  errors.push(
    `collections/${options.collectionId} already exists; update it in place `
    + 'instead of importing over it',
  );
}

if (errors.length > 0) {
  console.error('Import refused:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  path.join(dir, 'submission.json'),
  `${JSON.stringify(submission, null, 2)}\n`,
);
fs.writeFileSync(path.join(dir, 'collection.json'), files.get('collection.json'));
fs.writeFileSync(path.join(dir, 'tile.jpg'), files.get('gameart.jpg'));

const generated = writeGenerated(root);
if (generated.errors.length > 0) {
  console.error('Listing written but generation failed:');
  for (const error of generated.errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Imported "${manifest.info.name}" by ${manifest.info.author} as `
  + `collections/${options.collectionId} (${manifest.mods.length} mods).`,
);
console.log('Next: review the folder, run node tools/validate.mjs, '
  + 'and open a pull request.');
