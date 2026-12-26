const assert = require('node:assert/strict');
const test = require('node:test');
const { impact } = require('./pr-impact.cjs');

test('only known independent paths can skip expensive PR jobs', () => {
  assert.deepEqual(impact(['docs/guide.md', 'TikTokForWork/Chat.swift']), { worker: false, browser: false });
  assert.deepEqual(impact(['web-react/src/App.tsx', 'docs/guide.md']), { worker: false, browser: true });
  assert.deepEqual(impact(['e2e/spec.mjs']), { worker: true, browser: true });
});

test('mixed, unknown and empty changes keep coverage', () => {
  const full = { worker: true, browser: true };
  assert.deepEqual(impact([]), full);
  for (const file of [
    'worker/schema.sql', 'packages/core/src/publicMediaType.ts', '.github/scripts/migrate-columns.cjs',
    '.github/workflows/ci.yml', 'package-lock.json', 'new/path.js', 'docs-other/a', 'worker/a\ndocs/b',
  ]) {
    assert.deepEqual(impact(['web-react/src/App.tsx', file]), full, file);
  }
});
