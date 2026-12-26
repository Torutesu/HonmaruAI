import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { upsertMembership, upsertUser } from '../src/db.js';
import { listFollowups } from '../src/harness/followups.js';

const org = 'followup-list';
const otherOrg = 'followup-list-other';
const viewer = 'followup-reader';
const guest = 'followup-guest';
const at = '2026-01-01T00:00:00Z';

beforeEach(async () => {
  for (const login of [viewer, guest]) {
    await upsertUser(env.DB, { githubId: login, login, name: login });
    await upsertMembership(env.DB, org, login, login === guest ? 'guest' : 'member');
  }
  await upsertMembership(env.DB, otherOrg, viewer, 'member');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO businesses(org_id, slug, name, private, created_at) VALUES
      (?1, 'open', 'Open', 0, ?3), (?1, 'private', 'Private', 1, ?3),
      (?2, 'private', 'Other private', 1, ?3), (?2, 'missing', 'Other open', 0, ?3)`).bind(org, otherOrg, at),
    env.DB.prepare(`INSERT INTO conversation_members(org_id, channel, login, added_at) VALUES
      (?1, 'b:private', ?2, ?4), (?1, 'b:open', ?3, ?4),
      (?1, 'b:private', ?3, ?4)`).bind(org, viewer, guest, at),
  ]);
});

function followup(id, channel, { workspace = org, status = 'scheduled', due = at } = {}) {
  return env.DB.prepare(`INSERT INTO hx_followups(id, org_id, channel, instruction, due_at, status, created_by, created_at)
    VALUES (?1, ?2, ?3, 'Check again', ?4, ?5, ?6, ?7)`).bind(id, workspace, channel, due, status, viewer, at);
}

function observeReads(afterRead) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const statement = env.DB.prepare(sql).bind(...args);
          const read = async (method) => {
            const value = await statement[method]();
            await afterRead(sql, args);
            return value;
          };
          return { first: () => read('first'), all: () => read('all') };
        },
      };
    },
  };
}

async function revokePrivateAccess() {
  await env.DB.prepare('DELETE FROM conversation_members WHERE org_id = ?1 AND channel = ?2 AND login = ?3')
    .bind(org, 'b:private', viewer).run();
}

test('reuses consecutive approvals and preserves due date and ID order', async () => {
  await env.DB.batch([
    followup('e', 'b:private'), followup('d', 'b:open'), followup('c', 'b:private'),
    followup('b', 'b:private', { status: 'running' }),
    followup('a', 'b:open', { due: '2026-01-02T00:00:00Z' }),
    followup('missing-1', 'b:missing'), followup('missing-2', 'b:missing'),
    followup('other', 'b:private', { workspace: otherOrg }),
  ]);
  let checks = 0;
  const db = observeReads(sql => {
    if (sql.includes('SELECT u.* FROM users u JOIN memberships')) checks++;
  });
  expect((await listFollowups(db, org, { viewerId: viewer })).map(row => row.id)).toEqual(['b', 'c', 'd', 'e', 'a']);
  expect(checks).toBe(6);
  expect(await listFollowups(db, org, { viewerId: guest })).toEqual([]);
  expect(await listFollowups(db, otherOrg, { viewerId: viewer })).toEqual([]);
  await revokePrivateAccess();
  expect((await listFollowups(db, org, { viewerId: viewer })).map(row => row.id)).toEqual(['d', 'a']);
});

test('one interrupted room read hides only the row whose access check failed', async () => {
  await env.DB.batch([
    followup('a', 'b:private'), followup('b', 'b:private'), followup('c', 'b:open'), followup('d', 'b:private'),
  ]);
  let interrupted = false;
  const db = observeReads((sql, args) => {
    if (!interrupted && sql.includes('SELECT private, created_at FROM businesses') && args[1] === 'private') {
      interrupted = true;
      throw new Error('Room read interrupted');
    }
  });
  expect((await listFollowups(db, org, { viewerId: viewer })).map(row => row.id)).toEqual(['b', 'c', 'd']);
  expect(interrupted).toBe(true);
});

test('checks private room access again after reading another room', async () => {
  await env.DB.batch([followup('a', 'b:private'), followup('b', 'b:open'), followup('c', 'b:private')]);
  const db = observeReads(async (sql, args) => {
    if (sql.includes('SELECT 1 FROM businesses') && args[1] === 'open') await revokePrivateAccess();
  });
  expect((await listFollowups(db, org, { viewerId: viewer })).map(row => row.id)).toEqual(['a', 'b']);
});

test('checks access after reading the candidate rows and fails closed on a read error', async () => {
  await env.DB.batch([followup('one', 'b:private'), followup('two', 'b:private'), followup('three', 'b:open')]);
  const db = observeReads(async sql => {
    if (sql.includes('FROM hx_followups')) await revokePrivateAccess();
  });
  expect((await listFollowups(db, org, { viewerId: viewer })).map(row => row.id)).toEqual(['three']);

  const failed = observeReads(sql => {
    if (sql.includes('SELECT u.* FROM users u JOIN memberships')) throw new Error('Membership read failed');
  });
  await expect(listFollowups(failed, org, { viewerId: viewer })).rejects.toThrow('Membership read failed');
});

test('the unfiltered first page does not backfill past inaccessible rows', async () => {
  await env.DB.batch(Array.from({ length: 200 }, (_, i) => followup(`hidden-${i}`, 'b:missing')));
  await followup('later', 'b:open', { due: '2026-01-02T00:00:00Z' }).run();
  expect(await listFollowups(env.DB, org, { viewerId: viewer })).toEqual([]);
  expect((await listFollowups(env.DB, org, { channel: 'b:open', viewerId: viewer })).map(row => row.id)).toEqual(['later']);
});
