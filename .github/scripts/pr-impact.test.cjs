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

function select(paths) {
  const output = require('node:child_process').execFileSync(process.execPath, [require.resolve('./pr-impact.cjs')], {
    input: paths.join('\0') + '\0', encoding: 'utf8',
  });
  return Object.fromEntries(output.trim().split('\n').map(line => line.split('=')));
}

test('native test-only PRs always run the simulator, even when browser and Worker jobs skip', () => {
  for (const path of ['TikTokForWorkTests/ModelTests.swift', 'TikTokForWorkUITests/ReviewFlowUITests.swift']) {
    assert.deepEqual(select([path]), { required: 'true', worker: 'false', browser: 'false' }, path);
  }
});

test('empty input runs all suites and a move out of Worker keeps coverage', () => {
  const all = { required: 'true', worker: 'true', browser: 'true' };
  assert.deepEqual(select([]), all);
  assert.deepEqual(select(['worker/src/old.js', 'TikTokForWorkTests/new.swift']), all);
});

test('web privacy changes run both browser and iOS release checks', () => {
  assert.deepEqual(select(['web-react/public/privacy.html']), { required: 'true', worker: 'false', browser: 'true' });
});

test('the Worker imports the admin API specification from docs', () => {
  const full = { worker: true, browser: true };
  assert.deepEqual(impact(['docs/admin-api.openapi.json']), full);
  assert.deepEqual(impact(['docs/guide.md', 'docs/new-input.js']), full);
  assert.deepEqual(impact(['docs/guide.md']), { worker: false, browser: false });
});
