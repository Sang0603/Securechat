#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const pkgPath = path.resolve(__dirname, '..', 'package.json');

try {
  const raw = fs.readFileSync(pkgPath, 'utf8');
  const parsed = JSON.parse(raw);

  // Basic sanity checks
  if (!parsed.name || !parsed.version) {
    console.error('package.json is missing required fields (`name` or `version`).');
    process.exit(1);
  }

  if (!parsed.scripts || !parsed.scripts.dev) {
    console.error('package.json is missing a `scripts.dev` entry.');
    process.exit(1);
  }

  console.log('package.json looks valid.');
  process.exit(0);
} catch (err) {
  console.error('Failed to parse package.json:', err && err.message ? err.message : err);
  process.exit(1);
}
