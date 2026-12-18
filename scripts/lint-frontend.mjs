import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const frontendDir = fileURLToPath(new URL('../frontend/', import.meta.url));

function collectJavaScriptFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJavaScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

const files = collectJavaScriptFiles(frontendDir);
if (files.length === 0) {
  throw new Error('No frontend JavaScript files found to check.');
}

let failed = false;
for (const file of files) {
  const isClassicServiceWorker = path.basename(file) === 'sw.js';
  const result = isClassicServiceWorker
    ? spawnSync(process.execPath, ['--check', '--input-type=commonjs'], {
        input: readFileSync(file, 'utf8'),
        stdio: ['pipe', 'inherit', 'inherit'],
      })
    : spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.error) {
    console.error(`Could not check ${file}: ${result.error.message}`);
    failed = true;
  } else if (result.status !== 0) {
    failed = true;
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  console.log(`Frontend syntax check passed for ${files.length} JavaScript files.`);
}
