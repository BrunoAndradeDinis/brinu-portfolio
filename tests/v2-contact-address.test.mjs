import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');

const builtFiles = () => readdirSync(DIST, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

test('connect-src lists no google host', () => {
  const pages = builtFiles().filter((file) => file.endsWith('.html'));
  assert.ok(pages.length > 0);
  for (const page of pages) {
    const directive = readFileSync(page, 'utf8').match(/connect-src ([^;"]*)/)?.[1];
    assert.equal(directive?.trim(), "'self' data:", page);
  }
});
