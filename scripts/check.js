'use strict';
/*
 * Static checks for the unpacked extension: every file manifest.json points to exists,
 * and every JavaScript file parses.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const problems = [];

const referenced = new Set([
  manifest.background.service_worker,
  manifest.options_page,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap((c) => c.js || []),
]);
for (const file of referenced) {
  if (!fs.existsSync(path.join(root, file))) problems.push(`manifest.json references a missing file: ${file}`);
}

// Chrome injects a given file only once per page, even if two content_scripts entries (for example
// the page world and the isolated world) both list it. The second entry silently goes without it.
const injectedBy = new Map();
manifest.content_scripts.forEach((entry, index) => {
  for (const file of entry.js || []) {
    const other = injectedBy.get(file);
    const overlap = other && other.matches.some((m) => entry.matches.includes(m));
    if (overlap) {
      problems.push(`${file} is listed in content_scripts entries ${other.index} and ${index}; Chrome injects it only once.`);
    }
    injectedBy.set(file, { index, matches: entry.matches });
  }
});

const importScriptsRe = /importScripts\(([^)]*)\)/g;
const background = fs.readFileSync(path.join(root, manifest.background.service_worker), 'utf8');
for (const match of background.matchAll(importScriptsRe)) {
  for (const literal of match[1].match(/'[^']+'|"[^"]+"/g) || []) {
    const file = literal.slice(1, -1);
    if (!fs.existsSync(path.join(root, file))) problems.push(`background imports a missing file: ${file}`);
  }
}

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}
for (const file of jsFiles(root)) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    problems.push(`Syntax error in ${path.relative(root, file)}:\n${err.stderr}`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`OK: ${referenced.size} manifest files present, all JavaScript parses.`);
