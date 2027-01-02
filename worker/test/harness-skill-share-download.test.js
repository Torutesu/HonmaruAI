import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { upsertMembership, upsertUser } from '../src/db.js';
import { readSkillFile } from '../src/harness/skillFiles.js';
import { createSkillShare, downloadSkillShare, importSkillShare } from '../src/harness/skillShares.js';
import { parseSkillZip } from '../src/harness/skillZip.js';
import { createSkill } from '../src/harness/skills.js';

const org = 'share-download-source';
const destination = 'share-download-destination';
const actor = '9962';

async function fixture(fileCount, fileSize = 0) {
  await upsertUser(env.DB, { githubId: actor, login: 'skill-owner', name: 'Owner', locale: 'en' });
  await upsertMembership(env.DB, org, actor, 'member');
  await upsertMembership(env.DB, destination, actor, 'member');
  const { skill } = await createSkill(env.DB, org, { name: 'Procedure', description: 'A procedure', body: 'Instructions', visibility: 'private' }, actor);
  const { share, token } = await createSkillShare(env.DB, org, skill, actor, { confirmAnyoneWithLink: true });
  if (fileCount) {
    const insert = env.DB.prepare('INSERT INTO hx_skill_share_files (share_id, path, size, content) VALUES (?1, ?2, ?3, zeroblob(?3))');
    await env.DB.batch(Array.from({ length: fileCount }, (_, index) =>
      insert.bind(share.id, `files/${String(index).padStart(2, '0')}.bin`, fileSize)));
  }
  return { share, token };
}

function trackReads(runBatch = statements => env.DB.batch(statements)) {
  const calls = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return { bind(...args) {
        const bound = statement.bind(...args);
        return {
          statement: bound,
          async first() { calls.push('first'); return bound.first(); },
          async all() { calls.push('all'); return bound.all(); },
        };
      } };
    },
    batch(statements) {
      calls.push(statements.length);
      return runBatch(statements.map(({ statement }) => statement));
    },
  };
  return { db, calls };
}

const unavailable = { error: 'This Skill package is unavailable.', status: 404 };

test('downloads 64 small files in one content batch, including an empty file', async () => {
  const { share, token } = await fixture(63, 2048);
  await env.DB.prepare("UPDATE hx_skill_share_files SET size=0, content=x'' WHERE share_id=?1 AND path='files/00.bin'").bind(share.id).run();
  const { db, calls } = trackReads();
  const zip = await downloadSkillShare(db, token);
  const parsed = parseSkillZip(zip.bytes);
  expect(parsed.files.map(file => file.path)).toEqual(Array.from({ length: 63 }, (_, index) =>
    `files/${String(index).padStart(2, '0')}.bin`));
  expect(parsed.files.map(file => file.bytes.length)).toEqual([0, ...Array(62).fill(2048)]);
  expect(calls).toEqual(['first', 'all', 64, 'first']);
});

test.each([[0, 0], [2, 128 * 1024]])('downloads %i support files outside the batch budget or single-file threshold', async (count, size) => {
  const { token } = await fixture(count, size);
  const { db, calls } = trackReads();
  expect(parseSkillZip((await downloadSkillShare(db, token)).bytes).files.map(file => file.bytes.length))
    .toEqual(Array(count).fill(size));
  expect(calls).toEqual(['first', 'all', ...Array(count + 1).fill('first'), 'first']);
});

test.each(['missing during read', 'larger than its recorded size', 'invalid path'])('rejects a shared file that is %s', async problem => {
  const { share, token } = await fixture(1, 4);
  const { db } = trackReads(async statements => {
    if (problem === 'missing during read') {
      await env.DB.prepare("DELETE FROM hx_skill_share_files WHERE share_id=?1 AND path='files/00.bin'").bind(share.id).run();
    }
    const results = await env.DB.batch(statements);
    if (problem === 'larger than its recorded size') expect(results[1].results).toEqual([]);
    return results;
  });
  if (problem === 'larger than its recorded size') {
    await env.DB.prepare("UPDATE hx_skill_share_files SET content=zeroblob(1048576) WHERE share_id=?1 AND path='files/00.bin'").bind(share.id).run();
  }
  if (problem === 'invalid path') {
    await env.DB.prepare("UPDATE hx_skill_share_files SET path='../outside' WHERE share_id=?1 AND path='files/00.bin'").bind(share.id).run();
  }
  expect(await downloadSkillShare(db, token)).toEqual(unavailable);
});

test('download closes if the link is revoked after the content batch reads', async () => {
  const { share, token } = await fixture(1, 4);
  const { db } = trackReads(async statements => {
    const results = await env.DB.batch(statements);
    await env.DB.prepare("UPDATE hx_skill_shares SET revoked_at='2026-01-01' WHERE id=?1").bind(share.id).run();
    return results;
  });
  expect(await downloadSkillShare(db, token)).toEqual({ error: 'This Skill share link is unavailable.', status: 404 });
});

test('a failed content batch does not return an archive or retry reads', async () => {
  const { token } = await fixture(1, 4);
  const failure = new Error('D1 unavailable');
  const { db, calls } = trackReads(async () => { throw failure; });
  const result = await downloadSkillShare(db, token).catch(error => error);
  expect(result).toBe(failure);
  expect(calls).toEqual(['first', 'all', 2]);
});

test('import copies batched file bytes into a private Skill', async () => {
  const { share, token } = await fixture(1, 4);
  await env.DB.prepare("UPDATE hx_skill_share_files SET content=x'00ABFF00' WHERE share_id=?1 AND path='files/00.bin'").bind(share.id).run();
  const { db, calls } = trackReads();
  const imported = await importSkillShare(db, token, { orgId: destination, userId: actor, name: 'Imported procedure' });
  expect(imported.skill).toMatchObject({ name: 'Imported procedure', visibility: 'private' });
  expect(calls.slice(0, 4)).toEqual(['first', 'first', 'all', 2]);
  const copied = await readSkillFile(env.DB, destination, imported.skill.id, 'files/00.bin', actor);
  expect(copied.bytes).toEqual(Uint8Array.of(0, 0xab, 0xff, 0));
});
