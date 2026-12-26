import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { upsertMembership, upsertUser } from '../src/db.js';
import { mayUseConversation, readableConversation } from '../src/harness/conversationAccess.js';
import { memberRef } from '../src/team.js';

const org = 'conversation-access';
const at = '2026-01-01T00:00:00.000Z';
const group = 'g:0123456789abcdef';

beforeEach(async () => {
  for (const login of ['reader', 'peer', 'guest', 'outsider']) {
    await upsertUser(env.DB, { githubId: login, login, name: login });
    await upsertMembership(env.DB, login === 'outsider' ? 'other-org' : org, login, 'member');
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE memberships SET created_at = ?2 WHERE org_id = ?1').bind(org, at),
    env.DB.prepare(`UPDATE memberships SET role = ' Guest ' WHERE org_id = ?1 AND user_github_id = 'guest'`).bind(org),
    env.DB.prepare(`INSERT INTO businesses(org_id, slug, name, private, created_at) VALUES
      (?1, 'public', 'Public', 0, ?2), (?1, 'private', 'Private', 1, ?2),
      (?1, 'deleted', 'Deleted', 0, ?2), ('other-org', 'elsewhere', 'Elsewhere', 0, ?2)`).bind(org, at),
    env.DB.prepare(`INSERT INTO conversation_members(org_id, channel, login, added_at) VALUES
      (?1, 'b:public', 'guest', ?2), (?1, 'b:private', 'reader', ?2),
      (?1, 'b:private', 'guest', ?2), (?1, ?3, 'reader', ?2), (?1, ?3, 'peer', ?2)`).bind(org, at, group),
    env.DB.prepare(`INSERT INTO hx_room_access (org_id, channel, version, deleted_at)
      VALUES (?1, 'b:deleted', 1, ?2)`).bind(org, at),
  ]);
});

function observeReads(queries, beforeRead = async () => {}) {
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const statement = env.DB.prepare(sql).bind(...args);
          const read = async (method) => {
            queries.push(sql);
            await beforeRead(sql);
            return statement[method]();
          };
          return { first: () => read('first'), all: () => read('all') };
        },
      };
    },
  };
}

test('business lookups resolve room audiences without hydrating workspace member profiles', async () => {
  const queries = [];
  const db = observeReads(queries);
  await expect(readableConversation(db, org, 'reader', 'b:public')).resolves.toEqual({
    key: 'b:public', kind: 'business', slug: 'public', logins: ['guest', 'peer', 'reader'],
    deliveryBoundary: { businessCreatedAt: at, allowVirtual: false },
  });
  await expect(mayUseConversation(db, org, 'reader', 'b:private')).resolves.toBe(true);
  expect(queries.some(sql => sql.includes('AS userId'))).toBe(false);
});

test('business lookups deny guests, outsiders, invalid keys, and missing or deleted rooms', async () => {
  for (const [viewer, key] of [
    ['guest', 'b:public'], ['guest', 'b:private'], ['outsider', 'b:public'], ['peer', 'b:private'],
    ['reader', 'b:elsewhere'], ['reader', 'b:missing'], ['reader', 'b:deleted'], ['reader', 'b:Public'],
  ]) {
    await expect(readableConversation(env.DB, org, viewer, key)).resolves.toBeNull();
    await expect(mayUseConversation(env.DB, org, viewer, key)).resolves.toBe(false);
  }
});

test('business lookups fail closed on privacy, tombstone, audience and late existence read failures', async () => {
  for (const [key, sqlPart, rejects] of [
    ['b:public', 'JOIN memberships m ON m.user_github_id = u.github_id', true],
    ['b:public', 'SELECT private, created_at FROM businesses', false],
    ['b:public', 'FROM hx_room_access', false],
    ['b:public', 'SELECT u.login FROM memberships', true],
    ['b:private', 'SELECT login FROM conversation_members', true],
    ['b:public', 'SELECT 1 FROM businesses', true],
  ]) {
    const db = observeReads([], async (sql) => {
      if (sql.includes(sqlPart)) throw new Error('permission read failed');
    });
    const result = readableConversation(db, org, 'reader', key);
    if (rejects) await expect(result).rejects.toThrow('permission read failed');
    else await expect(result).resolves.toBeNull();
  }
});

test('the persisted room is rechecked after the room audience lookup', async () => {
  const db = observeReads([], async (sql) => {
    if (sql.includes('SELECT 1 FROM businesses')) {
      await env.DB.prepare(`DELETE FROM businesses WHERE org_id = ?1 AND slug = 'public'`).bind(org).run();
    }
  });
  await expect(readableConversation(db, org, 'reader', 'b:public')).resolves.toBeNull();
});

test('DM aliases and group members still resolve with workspace member profiles', async () => {
  const ref = await memberRef(org, 'peer');
  const alias = `dm:${ref}`;
  const stored = 'dm:peer|reader';
  const dm = await readableConversation(env.DB, org, 'reader', stored);
  expect(dm).toMatchObject({ key: stored, kind: 'dm', other: { login: 'peer', ref } });
  await expect(readableConversation(env.DB, org, 'reader', alias)).resolves.toEqual(dm);
  await expect(mayUseConversation(env.DB, org, 'reader', alias)).resolves.toBe(false);
  await expect(mayUseConversation(env.DB, org, 'reader', stored)).resolves.toBe(true);
  await expect(readableConversation(env.DB, org, 'reader', group)).resolves.toMatchObject({
    key: group, kind: 'group', others: [{ login: 'peer', ref }],
  });
  await expect(mayUseConversation(env.DB, org, 'outsider', group)).resolves.toBe(false);
});
