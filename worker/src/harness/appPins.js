import { mayUseApp } from './resourceAccess.js';
export async function appPins(db, orgId, userId, { display = false } = {}) {
  const sql = display
    ? `SELECT p.app_id, a.name, a.icon FROM hx_app_pins p
       JOIN hx_apps a ON a.org_id=p.org_id AND a.id=p.app_id AND a.deleted_at IS NULL
       WHERE p.org_id=?1 AND p.user_id=?2 ORDER BY p.created_at, p.app_id`
    : 'SELECT app_id FROM hx_app_pins WHERE org_id=?1 AND user_id=?2 ORDER BY created_at, app_id';
  const { results } = await db.prepare(sql).bind(orgId, String(userId)).all();
  const pins = [];
  const apps = [];
  for (const row of results || []) {
    if (!await mayUseApp(db, orgId, row.app_id, userId)) continue;
    pins.push(row.app_id);
    if (display) apps.push({ id: row.app_id, name: row.name, icon: row.icon || '📋' });
  }
  return display ? { pins, apps } : { pins };
}
export async function setAppPin(db, orgId, userId, appId, pinned) {
  if(typeof appId!=='string' || !/^[\w-]{1,80}$/.test(appId) || typeof pinned!=='boolean') return {error:'Invalid pin.',status:400};
  if(pinned && !(await mayUseApp(db,orgId,appId,userId))) return {error:'No such app.',status:404};
  if(pinned) await db.prepare('INSERT OR IGNORE INTO hx_app_pins (org_id,user_id,app_id,created_at) VALUES (?1,?2,?3,?4)').bind(orgId,String(userId),appId,new Date().toISOString()).run();
  else await db.prepare('DELETE FROM hx_app_pins WHERE org_id=?1 AND user_id=?2 AND app_id=?3').bind(orgId,String(userId),appId).run();
  return appPins(db,orgId,userId);
}
