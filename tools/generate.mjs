#!/usr/bin/env node
// Regenerates index.json and every collections/<collection-id>/detail.json from
// the listing source files. Creators and maintainers run this instead of
// hand-editing the generated files.
//
//   node tools/generate.mjs                 regenerate in place
//   node tools/generate.mjs --release-dir dist
//                                           also write each collection
//                                           zip, ready to attach to its
//                                           GitHub Release

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseAssetName, writeGenerated } from './lib/registry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let releaseDir = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--release-dir' && args[i + 1]) {
    releaseDir = path.resolve(root, args[i + 1]);
    i += 1;
  } else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

const { errors, index, zips } = writeGenerated(root);
if (errors.length > 0) {
  console.error('Cannot generate; fix these problems first:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`Generated index.json with ${index.collections.length} collection(s).`);
if (releaseDir) {
  fs.mkdirSync(releaseDir, { recursive: true });
  for (const entry of index.collections) {
    const name = releaseAssetName(entry.collectionId, entry.version);
    fs.writeFileSync(path.join(releaseDir, name), zips.get(entry.collectionId));
    console.log(`  wrote ${path.join(path.basename(releaseDir), name)} `
      + `(sha256 ${entry.download.sha256})`);
  }
}
