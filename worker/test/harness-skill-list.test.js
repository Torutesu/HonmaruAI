import { env } from 'cloudflare:test';
import { beforeEach, expect, test } from 'vitest';
import { listSkills } from '../src/harness/skills.js';

const org = 'skill-list';
const date = '2026-01-01';
const userId = 'reader-id';
const login = 'reader';

beforeEach(async () => {
  await env.DB.prepare('INSERT INTO users(github_id,login,created_at) VALUES (?1,?2,?3)').bind(userId, login, date).run();
  await env.DB.prepare("INSERT INTO memberships(org_id,user_github_id,role,created_at) VALUES (?1,?2,'member',?3)").bind(org, userId, date).run();
});

function readCounter(failOn = null) {
  const reads = [];
  return {
    reads,
    db: {
      prepare(query) {
        return {
          bind(...args) {
            expect(args.length).toBeLessThanOrEqual(100);
            const bound = env.DB.prepare(query).bind(...args);
            async function read(method) {
              reads.push({ query, args });
              if (failOn && query.includes(failOn)) throw new Error('Skill list read failed');
              return bound[method]();
            }
            return { all: () => read('all'), first: () => read('first') };
          },
        };
      },
    },
  };
}

function addSkill(id, owner = userId) {
  return env.DB.prepare("INSERT INTO hx_skills(id,org_id,name,body,created_by,created_at,updated_at) VALUES (?1,?2,?1,'Instructions',?3,?4,?4)")
    .bind(id, org, owner, date).run();
}

function link(id, skill = 'shared') {
  return env.DB.prepare('INSERT INTO hx_agent_skills(org_id,agent_id,skill_id,added_by,added_at) VALUES (?1,?2,?3,?4,?5)')
    .bind(org, id, skill, userId, date).run();
}

test('bounds reads for empty Skills, no assignments, and many linked agents', async () => {
  const { db, reads } = readCounter();
  const list = () => {
    reads.length = 0;
    return listSkills(db, org, userId);
  };

  expect(await list()).toEqual([]);
  expect(reads).toHaveLength(1);

  await addSkill('shared');
  expect(await list()).toMatchObject([{ id: 'shared', agents: [] }]);
  expect(reads).toHaveLength(2);

  let previous = 0;
  for (const [size, readCount] of [[1, 4], [60, 4], [101, 6]]) {
    const ids = Array.from({ length: size - previous }, (_, i) => `agent-${String(previous + i).padStart(3, '0')}`);
    const encoded = JSON.stringify(ids);
    await env.DB.prepare(`INSERT INTO custom_agents(org_id,id,handle,name,instructions,owner_login,created_at,updated_at)
      SELECT ?1,value,value,value,'Help','owner',?2,?2 FROM json_each(?3)`).bind(org, date, encoded).run();
    await env.DB.prepare(`INSERT INTO hx_agent_skills(org_id,agent_id,skill_id,added_by,added_at)
      SELECT ?1,value,'shared',?2,?3 FROM json_each(?4)`).bind(org, userId, date, encoded).run();
    const expected = Array.from({ length: size }, (_, i) => `agent-${String(i).padStart(3, '0')}`);
    expect(await list()).toMatchObject([{ id: 'shared', agents: expected }]);
    expect(reads).toHaveLength(readCount);
    previous = size;
  }
});

test('lists only live, accessible assignments and rechecks grants after revocation', async () => {
  await addSkill('shared');
  await addSkill('hidden', 'another-user');
  await env.DB.prepare("INSERT INTO hx_skill_access(org_id,skill_id,visibility,version) VALUES (?1,'hidden','private',1)").bind(org).run();

  const agents = [
    ['legacy', 'team', 'owner', null],
    ['mention-only', 'team', 'owner', 'everyone'],
    ['allowed-person', 'team', 'owner', 'people', '["reader"]'],
    ['other-person', 'team', 'owner', 'people', '["owner"]'],
    ['explicit-role', 'team', 'owner', 'people', 'null'],
    ['private', 'team', 'owner', 'private'],
    ['personal', 'personal', 'owner', 'everyone'],
    ['own-personal', 'personal', login, 'private'],
    ['deleted', 'team', 'owner', 'everyone'],
    ['foreign', 'team', 'owner', 'everyone'],
    ['hidden-only', 'team', 'owner', 'everyone'],
    ['missing-skill', 'team', 'owner', 'everyone'],
  ];
  for (const [id, scope, owner, access, people = '[]'] of agents) {
    await env.DB.prepare(`INSERT INTO custom_agents(org_id,id,handle,name,instructions,scope,owner_login,created_at,updated_at,deleted_at)
      VALUES (?1,?2,?2,?2,'Help',?3,?4,?5,?5,?6)`)
      .bind(id === 'foreign' ? 'elsewhere' : org, id, scope, owner, date, id === 'deleted' ? date : null).run();
    if (access) {
      await env.DB.prepare(`INSERT INTO hx_agent_profiles(org_id,agent_id,access,people,mention_only,updated_at)
        VALUES (?1,?2,?3,?4,?5,?6)`).bind(org, id, access, people, Number(id === 'mention-only'), date).run();
    }
    await link(id, id === 'hidden-only' ? 'hidden' : id === 'missing-skill' ? 'gone' : 'shared');
  }
  await link('missing-agent');
  for (const id of ['explicit-role', 'personal', 'deleted']) {
    await env.DB.prepare(`INSERT INTO hx_agent_members(org_id,agent_id,user_id,role,member_since,updated_by,updated_at)
      VALUES (?1,?2,?3,'member',?4,?3,?4)`).bind(org, id, userId, date).run();
  }

  const { db, reads } = readCounter();
  expect(await listSkills(db, org, userId)).toMatchObject([{
    id: 'shared', agents: ['allowed-person', 'explicit-role', 'legacy', 'mention-only', 'own-personal'],
  }]);
  const authorityReads = reads.filter(({ query }) => /FROM hx_agent_(profiles|members)/.test(query));
  expect(authorityReads).toHaveLength(2);
  for (const { args } of authorityReads) {
    for (const id of ['deleted', 'foreign', 'hidden-only', 'missing-agent', 'missing-skill']) expect(args).not.toContain(id);
  }

  await env.DB.prepare("UPDATE hx_agent_profiles SET access='private' WHERE org_id=?1 AND agent_id='explicit-role'").bind(org).run();
  await env.DB.prepare('UPDATE memberships SET created_at=?3 WHERE org_id=?1 AND user_github_id=?2').bind(org, userId, '2026-02-01').run();
  expect(await listSkills(db, org, userId)).toMatchObject([{
    id: 'shared', agents: ['allowed-person', 'legacy', 'mention-only', 'own-personal'],
  }]);

  for (const viewer of ['', 'unknown-user']) {
    expect(await listSkills(db, org, viewer)).toMatchObject([{ id: 'shared', agents: [] }]);
  }
  for (const query of ['FROM hx_agent_profiles', 'FROM hx_agent_members']) {
    await expect(listSkills(readCounter(query).db, org, userId)).rejects.toThrow('Skill list read failed');
  }
});
