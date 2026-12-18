#!/usr/bin/env node
// Validates the whole registry: every listing's source files, and that
// index.json and each detail.json match the generated output exactly.
// This is the check CI runs on every pull request. It only reads.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRegistry } from './lib/registry.mjs';

// Optional argument: registry root to validate. CI passes the pull
// request checkout here while running this script from the trusted base
// branch, so submitted code is never executed.
const root = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { errors, index } = validateRegistry(root);

if (errors.length > 0) {
  console.error(`Registry validation failed with ${errors.length} problem(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Registry OK: ${index.collections.length} collection(s) listed.`,
);
