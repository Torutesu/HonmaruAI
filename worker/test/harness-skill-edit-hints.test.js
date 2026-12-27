import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { createSession } from '../src/db.js';
import { handleHarness } from '../src/harness/routes.js';

const workspace = 'skill-edit-hints';
const repository = 'example/skill-edit-hints';
const viewer = 'viewer';
const other = 'other';
const date = '2026-01-01';
const roleQuery = 'SELECT role FROM memberships WHERE org_id = ?1 AND user_github_id = ?2';
let token;

beforeEach(async () => {
  await env.DB.prepare('INSERT INTO users(github_id,login,created_at) VALUES (?1,?1,?3),(?2,?2,?3)')
    .bind(viewer, other, date).run();
  await env.DB.prepare(`INSERT INTO memberships(org_id,user_github_id,role,created_at)
    VALUES (?1,?3,'member',?5),(?1,?4,'owner',?5),(?2,?3,'admin',?5),(?2,?4,'member',?5)`)
    .bind(workspace, repository, viewer, other, date).run();
  token = await createSession(env.DB, viewer, 'test');
});

function addSkills(ids, creator = other, orgId = workspace) {
  return env.DB.prepare(`INSERT INTO hx_skills(id,org_id,name,body,created_by,created_at,updated_at)
    SELECT value,?1,value,'Instructions',?2,?3,?3 FROM json_each(?4)`)
    .bind(orgId, creator, date, JSON.stringify(ids)).run();
}

function setRole(user, role, orgId = workspace) {
  return env.DB.prepare('UPDATE memberships SET role=?3 WHERE org_id=?1 AND user_github_id=?2')
    .bind(orgId, user, role).run();
}

function readList(orgId = workspace, readRole = read => read()) {
  // Authentication also reads the role to check for guests, before listing skills.
  let listing = false;
  let roleReads = 0;
  const DB = {
    batch: statements => env.DB.batch(statements),
    prepare(sql) {
      if (sql.includes('FROM hx_skills s')) listing = true;
      const statement = env.DB.prepare(sql);
      if (!listing || sql !== roleQuery) return statement;
      return {
        bind(...args) {
          const bound = statement.bind(...args);
          return {
            first() {
              roleReads++;
              return readRole(() => bound.first());
            },
          };
        },
      };
    },
  };
  const url = new URL('https://example.test/skills');
  url.searchParams.set('orgId', orgId);
  const response = handleHarness(new Request(url, { headers: { 'x-session-token': token } }), { DB }, url);
  return {
    response,
    async hints() {
      const result = await response;
      expect(result.status).toBe(200);
      const { skills } = await result.json();
      return {
        roleReads,
        skills: skills.map(({ id, canEdit, canShare }) => [id, canEdit, canShare]),
      };
    },
  };
}

test('shares one edit permission across a mixed list and rechecks a changed role on the next request', async () => {
  await addSkills(['a-shared', 'c-shared']);
  await addSkills(['b-owned'], viewer);
  const expected = canEdit => [
    ['a-shared', canEdit, false], ['b-owned', true, true], ['c-shared', canEdit, false],
  ];

  expect(await readList().hints()).toEqual({ roleReads: 1, skills: expected(false) });
  await setRole(viewer, 'admin');
  // A local admin lookup reads the role again after checking for a legacy owner.
  expect(await readList().hints()).toEqual({ roleReads: 2, skills: expected(true) });
  await setRole(viewer, 'member');
  expect(await readList().hints()).toEqual({ roleReads: 1, skills: expected(false) });
});

test('skips edit permission reads for empty and own-only lists and keeps private repository skills hidden', async () => {
  const unexpectedRead = () => { throw new Error('Unexpected edit permission read'); };
  await addSkills(['a-hidden'], other, repository);
  await env.DB.prepare("INSERT INTO hx_skill_access(org_id,skill_id,visibility,version) VALUES (?1,'a-hidden','private',1)")
    .bind(repository).run();
  expect(await readList(repository, unexpectedRead).hints()).toEqual({ roleReads: 0, skills: [] });

  await addSkills(['b-owned'], viewer, repository);
  expect(await readList(repository, unexpectedRead).hints()).toEqual({
    roleReads: 0, skills: [['b-owned', true, true]],
  });

  await addSkills(['c-shared', 'd-shared'], other, repository);
  expect(await readList(repository).hints()).toEqual({
    roleReads: 1,
    skills: [['b-owned', true, true], ['c-shared', true, false], ['d-shared', true, false]],
  });
  await setRole(viewer, 'member', repository);
  expect(await readList(repository).hints()).toEqual({
    roleReads: 1,
    skills: [['b-owned', true, true], ['c-shared', false, false], ['d-shared', false, false]],
  });
});

test('still promotes an admin in a legacy workspace without an owner', async () => {
  await setRole(other, 'member');
  await setRole(viewer, 'admin');
  await addSkills(['a-shared', 'b-shared']);

  expect(await readList().hints()).toEqual({
    roleReads: 2,
    skills: [['a-shared', true, false], ['b-shared', true, false]],
  });
  expect(await env.DB.prepare(roleQuery).bind(workspace, viewer).first()).toEqual({ role: 'owner' });
});

test('waits for one slow permission read across 1,000 skills', async () => {
  const ids = Array.from({ length: 1_000 }, (_, i) => `skill-${String(i).padStart(4, '0')}`);
  await addSkills(ids, other, repository);
  let delay;
  const slow = readList(repository, async read => {
    await (delay ??= new Promise(resolve => setTimeout(resolve, 25)));
    return read();
  });
  expect(await slow.hints()).toEqual({
    roleReads: 1,
    skills: ids.map(id => [id, true, false]),
  });
});

test('fails closed when the edit permission read is missing or throws', async () => {
  await addSkills(['a-shared'], other, repository);
  expect(await readList(repository, async () => null).hints()).toEqual({
    roleReads: 1,
    skills: [['a-shared', false, false]],
  });

  const failed = readList(repository, async () => { throw new Error('Edit permission read failed'); });
  await expect(failed.response).rejects.toThrow('Edit permission read failed');
});
