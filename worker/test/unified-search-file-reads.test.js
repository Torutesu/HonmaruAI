import { env } from 'cloudflare:test';
import { createHash } from 'node:crypto';
import { beforeEach, expect, test } from 'vitest';
import { appendFileVersion, createFileLedger } from '../src/harness/fileVersionLedger.js';
import { searchHarnessResources } from '../src/harness/unifiedSearch.js';
import { requestContext } from '../src/requestContext.js';

const ORG = 'personal:file-search-reads';
const USER = '9301';
const NEEDLE = 'NeedleStar';
const AT = '2026-01-01T00:00:00.000Z';
const fileId = index => `file-${String(index).padStart(2, '0')}`;
const objectKey = id => `org/${encodeURIComponent(ORG)}/workspace-files/${id}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (sql, ...args) => env.DB.prepare(sql).bind(...args).run();

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users(github_id,login,created_at) VALUES (?1,\'alice\',?2)').bind(USER, AT),
    env.DB.prepare('INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES (?1,?2,\'member\',?3)').bind(ORG, USER, AT),
    env.DB.prepare('INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES (?1,\'g:private\',\'alice\',?2)').bind(ORG, AT),
  ]);
});

async function seed(index, body = NEEDLE, scope = 'workspace') {
  const id = fileId(index);
  const key = objectKey(id);
  const bytes = new TextEncoder().encode(body);
  await createFileLedger(env.DB, { orgId: ORG, fileId: id, scope, path: `${id}.txt`, createdBy: USER, at: AT });
  await env.MEDIA.put(key, bytes);
  const { saved } = await appendFileVersion(env.DB, {
    orgId: ORG, fileId: id, expectedVersion: 0, objectKey: key, createdBy: USER, at: AT,
    contentHash: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', size: bytes.length,
  });
  expect(saved).toBe(true);
}

function observedSearch(beforeGet = async () => {}) {
  const reads = [];
  let active = 0;
  let peak = 0;
  const MEDIA = { async get(key) {
    const id = key.split('/').at(-1);
    reads.push(id);
    peak = Math.max(peak, ++active);
    try {
      await beforeGet(id);
      return await env.MEDIA.get(key);
    } finally {
      active--;
    }
  } };
  return {
    reads,
    get peak() { return peak; },
    search: (cursors = {}) => searchHarnessResources({ DB: env.DB, MEDIA }, ORG, USER, NEEDLE, { skipRecords: true, ...cursors }),
  };
}

test('ordered hits stop after the ninth live match and page without large reads', async () => {
  for (let i = 0; i < 12; i++) await seed(i);
  await seed(13, `${NEEDLE}${'x'.repeat(128 * 1024)}`);
  const observed = observedSearch(id => wait(id === fileId(0) ? 20 : 5));
  const first = await observed.search();
  expect(first.files.map(file => file.id)).toEqual(Array.from({ length: 8 }, (_, i) => fileId(i)));
  expect(first.filesTruncated).toBe(true);
  expect(JSON.parse(first.filesNextCursor)).toEqual({ updatedAt: AT, id: fileId(7) });
  expect(observed.reads).toHaveLength(9);
  expect(observed.peak).toBe(5);

  const second = await observed.search({ file: first.filesNextCursor });
  expect(second.files.map(file => file.id)).toEqual([8, 9, 10, 11].map(fileId));
  expect(second.filesTruncated).toBe(false);
  expect(second.filesNextCursor).toBeNull();
  expect(observed.reads).not.toContain(fileId(13));
  const readCount = observed.reads.length;
  expect(await observed.search({ skipFiles: true })).toMatchObject({ files: [], filesTruncated: false, filesNextCursor: null });
  expect(observed.reads).toHaveLength(readCount);
});

test('sparse and empty pages keep the scan cursor and skip an unreadable object', async () => {
  for (let i = 0; i < 27; i++) await seed(i, [3, 15, 24, 26].includes(i) ? NEEDLE : 'unrelated');
  const observed = observedSearch(async id => {
    if (id === fileId(3)) throw Error('R2 read dropped');
  });
  const first = await observed.search();
  expect(first.files.map(file => file.id)).toEqual([15, 24].map(fileId));
  expect(first.filesTruncated).toBe(true);
  expect(JSON.parse(first.filesNextCursor)).toEqual({ updatedAt: AT, id: fileId(24) });
  expect(observed.reads).toHaveLength(25);
  expect((await observed.search({ file: first.filesNextCursor })).files.map(file => file.id)).toEqual([fileId(26)]);

  const miss = await searchHarnessResources({ DB: env.DB, MEDIA: env.MEDIA }, ORG, USER, 'AbsentTerm', { skipRecords: true });
  expect(miss).toMatchObject({ files: [], filesTruncated: true, filesNextCursor: first.filesNextCursor });
});

test('rechecks earlier hits when later reads revoke, purge, delete or supersede them', async () => {
  await seed(0, NEEDLE, 'g:private');
  for (let i = 1; i < 14; i++) await seed(i);
  const observed = observedSearch(async id => {
    if (id !== fileId(5)) return;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM conversation_members WHERE org_id=?1 AND channel='g:private'").bind(ORG),
      env.DB.prepare(`INSERT INTO hx_workspace_file_purges(org_id,file_id,version,created_by,created_at,reason)
        VALUES (?1,?2,1,?3,?4,'test')`).bind(ORG, fileId(1), USER, AT),
      env.DB.prepare('INSERT INTO media_deletions(key,org_id,created_at,next_at) VALUES (?1,?2,?3,?3)').bind(objectKey(fileId(2)), ORG, AT),
    ]);
    await appendFileVersion(env.DB, { orgId: ORG, fileId: fileId(3), expectedVersion: 1, kind: 'deleted', createdBy: USER, at: AT });
    const bytes = new TextEncoder().encode(NEEDLE);
    await appendFileVersion(env.DB, {
      orgId: ORG, fileId: fileId(4), expectedVersion: 1, createdBy: USER, at: AT,
      objectKey: objectKey(fileId(4)), contentHash: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', size: bytes.length,
    });
  });
  const result = await observed.search();
  expect(result.files.map(file => file.id)).toEqual(Array.from({ length: 8 }, (_, i) => fileId(i + 5)));
  expect(result.filesTruncated).toBe(true);
  expect(JSON.parse(result.filesNextCursor)).toEqual({ updatedAt: AT, id: fileId(12) });
});

test('overlapping searches in one request share the five-read limit without losing hits', async () => {
  for (let i = 0; i < 10; i++) await seed(i);
  const observed = observedSearch(() => wait(15));
  const [first, second] = await requestContext.run({}, () => Promise.all([observed.search(), observed.search()]));
  expect(first.files).toHaveLength(8);
  expect(second).toEqual(first);
  expect(observed.reads).toHaveLength(18);
  expect(observed.peak).toBe(5);
});
