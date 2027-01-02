import { env } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { createAppShare, readAppShare } from '../src/harness/appShares.js';

const orgId = 'snapshot-workspace';
const tableId = 'snapshot-table';
const at = '2026-01-01T00:00:00.000Z';
const html = '<h1>Public snapshot</h1>';
const plainView = { id: 'view', name: 'By title', type: 'table', sort: '-title' };

async function fixture(view = plainView) {
  const db = env.DB;
  const definition = { custom: { published: html }, views: [view] };
  const app = { id: 'snapshot-app', version: 4, definition };
  await db.batch([
    db.prepare(`INSERT INTO hx_tables (id,org_id,name,columns,created_by,created_at,updated_at)
      VALUES (?1,?2,'Snapshot','[{"id":"title","name":"Title","type":"text"}]','fixture',?3,?3)`).bind(tableId, orgId, at),
    db.prepare(`INSERT INTO hx_apps (id,org_id,name,table_id,version,definition,created_by,created_at,updated_at)
      VALUES (?1,?2,'Snapshot',?3,?4,?5,'fixture',?6,?6)`).bind(app.id, orgId, tableId, app.version, JSON.stringify(definition), at),
    db.prepare("INSERT INTO hx_app_access (org_id,app_id,visibility,version) VALUES (?1,?2,'private',2)").bind(orgId, app.id),
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(501) UNION ALL SELECT n-1 FROM seq WHERE n>1)
      INSERT INTO hx_rows (id,table_id,org_id,data,position,created_by,created_at,updated_at)
      SELECT printf('row-%03d',n),?1,?2,json_object('title',printf('%03d',n)),n/2,'fixture',?3,?3 FROM seq`).bind(tableId, orgId, at),
    db.prepare(`INSERT INTO hx_rows (id,table_id,org_id,data,position,created_by,created_at,updated_at)
      VALUES ('other-workspace',?1,'other-workspace','{}',-1,'fixture',?3,?3),
             ('other-table','other-table',?2,'{}',-1,'fixture',?3,?3)`).bind(tableId, orgId, at),
  ]);
  const { token } = await createAppShare(db, orgId, app, 'fixture', {
    version: app.version, accessVersion: 2, confirmDataExposure: true,
  }, { version: 2 });
  return { token, app };
}

function observeRows(onRows) {
  return {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      if (!/FROM hx_rows\b/i.test(sql)) return statement;
      return {
        bind(...args) {
          return {
            async all() {
              const result = await statement.bind(...args).all();
              await onRows(result.results);
              return result;
            },
          };
        },
      };
    },
  };
}

test('public App snapshot reads only its first 500 rows in table order', async () => {
  const { token } = await fixture();
  const rowReads = [];
  const snapshot = await readAppShare(observeRows(rows => rowReads.push(rows.length)), token);
  expect(snapshot.html).toBe(html);
  expect(snapshot.rows.map(row => row.id)).toEqual(Array.from({ length: 500 }, (_, i) => `row-${String(i + 1).padStart(3, '0')}`));
  expect(snapshot.rows[0]).toEqual({
    id: 'row-001', tableId, values: { title: '001' }, position: 0,
    createdBy: 'fixture', updatedBy: null, createdAt: at, updatedAt: at,
  });
  expect(rowReads).toEqual([500]);
});

test('public App snapshot denies a permission change during the row read', async () => {
  const { token, app } = await fixture();
  const db = observeRows(() => env.DB.prepare('UPDATE hx_app_access SET version=3 WHERE org_id=?1 AND app_id=?2').bind(orgId, app.id).run());
  expect(await readAppShare(db, token)).toEqual({ error: 'This app link is unavailable.', status: 404 });
});

test('public App snapshot preserves filtered views and exposes no rows for malformed filters', async () => {
  const { token, app } = await fixture({ ...plainView, filters: [{ column: 'title', op: 'eq', value: '501' }] });
  const snapshot = await readAppShare(env.DB, token);
  expect(snapshot.rows).toHaveLength(500);
  expect(snapshot.rows.at(-1).id).toBe('row-500');
  const malformed = { ...app.definition, views: [{ ...plainView, filters: true }] };
  await env.DB.prepare('UPDATE hx_apps SET definition=?3 WHERE org_id=?1 AND id=?2').bind(orgId, app.id, JSON.stringify(malformed)).run();
  await expect(readAppShare(env.DB, token)).rejects.toThrow();
});
