#!/usr/bin/env node
// Validates the whole registry: every listing's source files, and that
// index.json and each detail.json match the generated output exactly.
// This is the check CI runs on every pull request. It only reads.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRegistry } from './lib/registry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { errors, index } = validateRegistry(root);

if (errors.length > 0) {
  console.error(`Registry validation failed with ${errors.length} problem(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Registry OK: ${index.collections.length} collection(s) listed.`,
);
