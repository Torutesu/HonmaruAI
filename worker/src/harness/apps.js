import { mayUseConversation } from './conversationAccess.js';
import { conversationWriteAuthority } from './conversationWriteAuthority.js';
import { getMessage } from '../channels.js';
import { SYSTEM_COLUMN_IDS, isSystemTimestamp, queryValue } from './systemColumns.js';
// Apps: internal tools built on a Table (docs/kylon-gap-plan.md).
//
// An app is a table plus views over it — table, board, metrics — kept as a
// versioned definition. It can be linked to rooms, where it shows next to the
// conversation. Apps start from a template or from a sentence ("an invoice
// tracker for #ops"); with a model the sentence can describe any table, and
// without one it still lands on the closest template.

import { TEMPLATES, matchTemplate } from "./templates.js";
import { prepareTable, getTable, listOrderedTableRows, cleanValues, normalizeColumns, planTableUpdate, MAX_ROWS } from "./tables.js";
import { normalizeMemberFields } from "./memberFields.js";
import { dateInTimeZone, isValidDateOnly, parseRfc3339, validTimeZone } from './temporal.js';

export const VIEW_TYPES = ["table", "board", "metrics", "calendar"];
export const METRIC_OPS = ["count", "sum", "avg", "min", "max"];
export const MAX_APPS_PER_ORG = 100;

const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const now = () => new Date().toISOString();
const parse = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

/// Views as the app keeps them: each names columns by id, so a column the
/// table no longer has is dropped instead of breaking the app.
export function normalizeDefinition(definition, columns) {
  const ids = new Set(columns.map((c) => c.id));
  const byName = new Map(columns.map((c) => [c.name.toLowerCase(), c.id]));
  const col = (ref) => (ids.has(ref) ? ref : byName.get(String(ref ?? "").toLowerCase()) || null);
  const queryCol = ref => SYSTEM_COLUMN_IDS.includes(ref) ? ref : col(ref);
  const where = (w, resolve = queryCol) => {
    if (!w || typeof w !== "object") return undefined;
    const out = {};
    for (const [k, v] of Object.entries(w)) {
      const id = resolve(k);
      if (id) out[id] = (Array.isArray(v) ? v : [v]).map(String);
    }
    return Object.keys(out).length ? out : undefined;
  };
  const views = [];
  for (const raw of Array.isArray(definition?.views) ? definition.views.slice(0, 12) : []) {
    const type = VIEW_TYPES.includes(raw?.type) ? raw.type : null;
    if (!type) continue;
    const view = { id: typeof raw.id === "string" ? raw.id.slice(0, 32) : newId("view"), type, name: String(raw.name || type).slice(0, 40) };
    if (Array.isArray(raw.filters)) view.filters = raw.filters.slice(0,20).filter(f => queryCol(f?.column) && ['eq','neq','contains','empty','not_empty','gt','lt'].includes(f.op)).map(f => ({column:queryCol(f.column),op:f.op,value:String(f.value ?? '').slice(0,500)}));
    if (type === 'table' && col(raw.groupBy)) view.groupBy = col(raw.groupBy);
    const w = where(raw.where);
    if (w) view.where = w;
    if (raw.sort) {
      const desc = String(raw.sort).startsWith("-");
      const id = queryCol(String(raw.sort).replace(/^-/, ""));
      if (id) view.sort = desc ? `-${id}` : id;
    }
    if (type === "calendar") {
      const dateColumn = col(raw.dateColumn) || columns.find(c => ['date', 'datetime'].includes(c.type))?.id;
      if (!columns.some(c => c.id === dateColumn && ['date', 'datetime'].includes(c.type))) continue;
      view.dateColumn = dateColumn;
      view.timeZone = validTimeZone(raw.timeZone) ? raw.timeZone : 'UTC';
    }
    if (type === "board") {
      const groupBy = col(raw.groupBy) || columns.find((c) => c.type === "select")?.id;
      if (!groupBy) continue;
      view.groupBy = groupBy;
    }
    if (type === "metrics") {
      view.metrics = (Array.isArray(raw.metrics) ? raw.metrics.slice(0, 8) : [])
        .map((m) => {
          const op = METRIC_OPS.includes(m?.op) ? m.op : "count";
          const metric = { label: String(m?.label || op).slice(0, 40), op };
          if (op !== "count") {
            const c = col(m.column);
            if (!c) return null;
            metric.column = c;
          }
          const mw = where(m.where, col);
          if (mw) metric.where = mw;
          if (m.overdue) {
            const c = col(m.overdue);
            if (c) metric.overdue = c;
          }
          return metric;
        })
        .filter(Boolean);
    }
    views.push(view);
  }
  if (!views.length) views.push({ id: newId("view"), type: "table", name: "All" });
  return { views };
}

const matches = (values, where) => !where || Object.entries(where).every(([k, allowed]) => allowed.includes(String(values[k] ?? "")));

/// What a view shows, worked out on the server so every client — web, iOS,
/// an agent over MCP — reads the same numbers.
export function computeView(view, table, rows, today = new Date().toISOString().slice(0, 10)) {
  let shown = rows.filter((r) => (!view.where || Object.entries(view.where).every(([key, allowed]) => allowed.includes(String(queryValue(r,key) ?? '')))) && (view.filters || []).every(f => {
    const value=queryValue(r,f.column); const empty=value==null || value==='' || Array.isArray(value)&&value.length===0; const text=String(value ?? '');
    if(f.op==='empty') return empty;
    if(f.op==='not_empty') return !empty;
    const column=table.columns.find(c=>c.id===f.column);
    if(column?.type==='relation'&&['eq','neq','contains'].includes(f.op)) {
      const has=Array.isArray(value)?value.some(id=>String(id)===f.value):text===f.value;
      return f.op==='neq'?!has:has;
    }
    if(isSystemTimestamp(f.column)) {
      // The editor and visible timestamps have second precision.
      const a=Math.floor(Date.parse(text)/1000), b=Math.floor(Date.parse(f.value)/1000);
      if(!Number.isFinite(a)||!Number.isFinite(b)) return false;
      if(f.op==='eq') return a===b;
      if(f.op==='neq') return a!==b;
      if(f.op==='gt') return a>b;
      if(f.op==='lt') return a<b;
    }
    if(column?.type==='datetime') {
      const a=parseRfc3339(text), b=parseRfc3339(f.value);
      if(a===null||b===null)return false;
      if(f.op==='eq')return a===b;
      if(f.op==='neq')return a!==b;
      if(f.op==='gt')return a>b;
      if(f.op==='lt')return a<b;
    }
    if(f.op==='eq') return text===f.value;
    if(f.op==='neq') return text!==f.value;
    if(f.op==='contains') return text.toLocaleLowerCase().includes(f.value.toLocaleLowerCase());
    if(empty) return false;
    const numeric=column?.type==='number';
    const a=numeric?Number(value):text, b=numeric?Number(f.value):f.value;
    return f.op==='gt'?a>b:a<b;
  }));
  if (view.sort) {
    const desc = view.sort.startsWith("-");
    const key = view.sort.replace(/^-/, "");
    shown = [...shown].sort((a, b) => {
      let x = queryValue(a,key), y = queryValue(b,key);
      if(isSystemTimestamp(key)) { x=Number.isFinite(Date.parse(x))?Date.parse(x):null; y=Number.isFinite(Date.parse(y))?Date.parse(y):null; }
      const column=table.columns.find(c=>c.id===key);
      if(column?.type==='datetime') { x=parseRfc3339(x); y=parseRfc3339(y); }
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return desc ? -c : c;
    });
  }
  if (view.type === "calendar") {
    const days = new Map();
    const undated = [];
    const dateColumn = table.columns.find(column => column.id === view.dateColumn);
    for (const row of shown) {
      const date = row.values[view.dateColumn];
      const day = dateColumn?.type === 'datetime'
        ? dateInTimeZone(parseRfc3339(date), view.timeZone || 'UTC')
        : isValidDateOnly(date) ? date : null;
      if (!day) { undated.push(row); continue; }
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(row);
    }
    return { ...view, days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) => ({ date, rows })), undated };
  }
  if (view.type === "board" || view.type === "table" && view.groupBy) {
    const column = table.columns.find((c) => c.id === view.groupBy);
    const lanes = (column?.options || []).map((option) => ({ key: option, rows: [] }));
    const none = { key: null, rows: [] };
    for (const row of shown) {
      const value = row.values[view.groupBy];
      if(value == null || value === '') { none.rows.push(row); continue; }
      const key=String(value);
      let lane=lanes.find(l=>l.key===key);
      if(!lane) { lane={key,rows:[]}; lanes.push(lane); }
      lane.rows.push(row);
    }
    if (none.rows.length) lanes.push(none);
    return { ...view, lanes, rows: shown };
  }
  if (view.type === "metrics") {
    const values = (view.metrics || []).map((m) => {
      let set = shown.filter((r) => matches(r.values, m.where));
      if (m.overdue) set = set.filter((r) => r.values[m.overdue] && r.values[m.overdue] < today);
      const nums = m.column ? set.map((r) => r.values[m.column]).filter((v) => typeof v === "number") : [];
      let value;
      switch (m.op) {
        case "sum": value = nums.reduce((a, b) => a + b, 0); break;
        case "avg": value = nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100 : null; break;
        case "min": value = nums.length ? Math.min(...nums) : null; break;
        case "max": value = nums.length ? Math.max(...nums) : null; break;
        default: value = set.length;
      }
      return { ...m, value };
    });
    return { ...view, values };
  }
  return { ...view, rows: shown };
}

const publicApp = (row) => row && ({
  id: row.id, orgId: row.org_id, name: row.name, description: row.description || "", icon: row.icon || "📋",
  tableId: row.table_id, template: row.template || null, version: row.version,
  definition: parse(row.definition, { views: [] }),
  createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
});

export async function getApp(db, orgId, id) {
  return publicApp(await db.prepare("SELECT * FROM hx_apps WHERE id = ?1 AND org_id = ?2 AND deleted_at IS NULL").bind(id, orgId).first());
}

export async function listApps(db, orgId, { channel } = {}) {
  const sql = channel
    ? "SELECT a.* FROM hx_apps a JOIN hx_app_links l ON l.app_id = a.id WHERE a.org_id = ?1 AND a.deleted_at IS NULL AND l.channel = ?2 ORDER BY a.created_at ASC"
    : "SELECT * FROM hx_apps WHERE org_id = ?1 AND deleted_at IS NULL ORDER BY created_at ASC";
  const stmt = db.prepare(sql);
  const { results } = await (channel ? stmt.bind(orgId, channel) : stmt.bind(orgId)).all();
  const apps = (results || []).map(publicApp);
  if (!apps.length) return apps;
  const { results: links } = await db
    .prepare(`SELECT app_id, channel FROM hx_app_links WHERE org_id = ?1 AND app_id IN (${apps.map((_, i) => `?${i + 2}`).join(",")})`)
    .bind(orgId, ...apps.map((a) => a.id))
    .all();
  for (const app of apps) app.channels = (links || []).filter((l) => l.app_id === app.id).map((l) => l.channel);
  return apps;
}

/// Build an app: a new table from the spec, its views, and the first version.
export async function appCreationSource(db, orgId, by, sourceThreadId) {
  const source = typeof sourceThreadId === 'string' ? await getMessage(db, orgId, sourceThreadId) : null;
  if (!source || source.deleted_at || source.parent_id || !await mayUseConversation(db, orgId, by, source.channel)) {
    return { error: 'No such source thread.', status: 404 };
  }
  const room = source.channel.startsWith('b:')
    ? await db.prepare('SELECT private,created_at FROM businesses WHERE org_id = ? AND slug = ?').bind(orgId, source.channel.slice(2)).first()
    : null;
  if(source.channel.startsWith('b:') && (!room || !room.created_at))return {error:'No such source thread.',status:404};
  return { source, private: !room || Boolean(room.private), roomCreatedAt:room?.created_at || null };
}

export async function createApp(db, { orgId, by, name, tableName, description, icon, columns, definition, template, sample = [], channel, sourceThreadId, sourceBodyExpected = null, privateByDefault = false, channelCreatedAt = null, channelPrivateAt = null }, { commitGuard, announceInSource = false } = {}) {
  let source=null, sourcePrivate=false;
  if(sourceThreadId){
    const origin = await appCreationSource(db, orgId, by, sourceThreadId);
    if (origin.error) return origin;
    if((channelCreatedAt && origin.roomCreatedAt!==channelCreatedAt) || (channelPrivateAt!==null && origin.private!==channelPrivateAt))return {error:'The source conversation changed. Try again.',status:409};
    source = origin.source; sourcePrivate = origin.private; channelCreatedAt=channelCreatedAt||origin.roomCreatedAt;
    channel=source.channel;
    if(channel.startsWith('b:'))channelPrivateAt=channelPrivateAt??origin.private;
  }
  if(channel && String(channel).startsWith('b:') && (channelCreatedAt===null || channelPrivateAt===null)) {
    const room=await db.prepare('SELECT private,created_at FROM businesses WHERE org_id=? AND slug=?').bind(orgId,String(channel).slice(2)).first();
    if(room){channelCreatedAt=channelCreatedAt||room.created_at;channelPrivateAt=channelPrivateAt??Boolean(room.private);}
  }
  const count = await db.prepare("SELECT COUNT(*) AS n FROM hx_apps WHERE org_id = ?1").bind(orgId).first();
  if (Number(count?.n || 0) >= MAX_APPS_PER_ORG) return { error: "This workspace has as many apps as it can hold." };
  const clean = String(name ?? "").trim().slice(0, 80);
  if (!clean) return { error: "Give the app a name." };
  const cleanTableName = String(tableName ?? "").trim().slice(0, 80) || clean;
  const made = await prepareTable(db, { orgId, name: cleanTableName, columns, by });
  if (made.error) return made;
  const table = made.table;
  const def = normalizeDefinition(definition, table.columns);
  const id = newId("app");
  const at = now();
  const insertApp = db
    .prepare(
      `INSERT INTO hx_apps (id, org_id, name, description, icon, table_id, template, version, definition, created_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8,
         CASE WHEN EXISTS(SELECT 1 FROM memberships member WHERE member.org_id=?2 AND member.user_github_id=?9 AND LOWER(TRIM(COALESCE(member.role,'guest')))!='guest'
           AND NOT EXISTS(SELECT 1 FROM workspace_deletions deletion WHERE deletion.org_id=member.org_id AND deletion.purge_started_at IS NOT NULL)
           AND NOT EXISTS(SELECT 1 FROM workspace_tombstones deleted WHERE deleted.org_id=member.org_id)) THEN ?9 ELSE NULL END, ?10, ?10)`,
    )
    .bind(id, orgId, clean, String(description || "").slice(0, 300), String(icon || "📋").slice(0, 8), table.id, template || null, JSON.stringify(def), String(by), at);
  // Publish the app and its inherited policy together: no workspace-visible
  // interval for an app originating in a private room, DM or agent chat.
  const statements = [...(commitGuard ? [commitGuard(id)] : []), made.statement, insertApp, ...(sourcePrivate || privateByDefault ? [db.prepare(
    "INSERT INTO hx_app_access(org_id,app_id,visibility,version) VALUES (?,?,'private',1)",
  ).bind(orgId,id)] : [])];
  statements.push(db
    .prepare("INSERT INTO hx_app_versions (app_id, org_id, version, definition, note, created_by, created_at) VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6)")
    .bind(id, orgId, JSON.stringify({ name: clean, tableName: table.name, columns: table.columns, ...def }), "Created", String(by), at));
  for (const [position,values] of (Array.isArray(sample) ? sample : []).slice(0,20).entries()) statements.push(db.prepare(
    'INSERT INTO hx_rows(id,table_id,org_id,data,position,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).bind(newId('row'),table.id,orgId,JSON.stringify(cleanValues(table.columns,values)),position+1,String(by),String(by),at,at));
  if(channel) statements.push(db.prepare(`INSERT INTO hx_app_links(app_id,org_id,channel,created_by,created_at)
    VALUES (?1,?2,CASE WHEN ${conversationWriteAuthority('?2','?3','?4')}
      AND (?6 IS NULL OR EXISTS(SELECT 1 FROM channel_messages root WHERE root.org_id=?2 AND root.id=?6 AND root.channel=?3 AND root.deleted_at IS NULL AND root.parent_id IS NULL AND (?10 IS NULL OR root.body=?10)))
      AND (substr(?3,1,2)!='b:' OR EXISTS(SELECT 1 FROM businesses room WHERE room.org_id=?2 AND 'b:'||room.slug=?3
        AND (?8 IS NULL OR room.created_at=?8) AND (?9 IS NULL OR room.private=?9) AND (?7=1 OR room.private=0)))
      AND (?7=1 OR substr(?3,1,2)='b:') THEN ?3 ELSE NULL END,?4,?5)`)
    .bind(id,orgId,String(channel).trim().slice(0,200),String(by),at,source?.id||null,sourcePrivate||privateByDefault?1:0,channelCreatedAt,channelPrivateAt===null?null:Number(channelPrivateAt),sourceBodyExpected));
  if(source) statements.push(db.prepare(`INSERT INTO hx_app_conversation_sources(org_id,app_id,channel,thread_id,created_by)
    VALUES (?,?,?,(SELECT id FROM channel_messages WHERE org_id=? AND id=? AND channel=? AND deleted_at IS NULL AND parent_id IS NULL),?)`)
    .bind(orgId,id,source.channel,orgId,source.id,source.channel,String(by)));
  // The result lives in the same transaction as the app: retries cannot
  // announce it twice, and failed publication cannot leave a success reply.
  const announcementId = source && announceInSource ? `app-created-${id}` : null;
  if(announcementId){
    const label=clean.replace(/[\\\[\]()*`]/g,'\\$&');
    const body=`[${label}](#/apps/${encodeURIComponent(id)}/${encodeURIComponent(orgId)}) を作成しました。\n${table.columns.map(column=>column.name).join('・')}の項目を設定しました。`;
    statements.push(db.prepare(`INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at,parent_id)
      VALUES (?,?,?,NULL,'ai',?,?,?)`).bind(announcementId,orgId,source.channel,body,at,source.id));
  }
  try { await db.batch(statements); }
  catch(error) {
    if(/NOT NULL constraint failed: hx_apps\.created_by/i.test(String(error?.message || error))) {
      return {error:'Workspace membership is required.',status:403};
    }
    // The guarded link's NOT NULL constraint rolls back the whole batch,
    // including a generation job's commit guard, when access changed.
    if(channel && /NOT NULL constraint failed: hx_app_links\.channel/i.test(String(error?.message || error))) {
      return {error:'The source conversation or its access changed. Try again.',status:409};
    }
    throw error;
  }
  return { app: await getApp(db, orgId, id), ...(announcementId ? {announcementId} : {}) };
}

export async function createFromTemplate(db, { orgId, by, template, name, tableName, channel, sourceThreadId, withSample = true, privateByDefault = false, channelCreatedAt = null, channelPrivateAt = null }) {
  const t = TEMPLATES[template];
  if (!t) return { error: "No such template." };
  return createApp(db, {
    orgId, by, template, channel, sourceThreadId, channelCreatedAt, channelPrivateAt,
    name: name || t.name, tableName: tableName || t.tableName || t.name, description: t.description, icon: t.icon,
    columns: t.columns, definition: { views: t.views }, sample: withSample ? t.sample : [], privateByDefault,
  });
}

/// A new version: change the name, the views, or the table's columns. The
/// previous definition is kept, so a change can be undone.
export async function updateApp(db, orgId, id, { name, tableName, description, icon, columns, definition, note, expectedVersion }, by, actorId) {
  const app = await getApp(db, orgId, id);
  if (!app) return { error: "No such app.", status: 404 };
  if (expectedVersion !== undefined && expectedVersion !== app.version) return { error: "This app changed. Reload before saving.", status: 409 };
  const existingViewIds=new Set((Array.isArray(app.definition.views)?app.definition.views:[]).map(view=>view.id));
  const introducedIds=def=>def.views.map(view=>view.id).filter(viewId=>viewId.startsWith('personal_')&&!existingViewIds.has(viewId));
  let table = await getTable(db, orgId, app.tableId);
  // The table's new columns, written only in the same transaction as the
  // app's new version below: a save that loses to another leaves both alone.
  let schema = null;
  if (columns !== undefined || tableName !== undefined) {
    schema = await planTableUpdate(db, orgId, app.tableId, { name: tableName, columns }, planned => ({ sql: `EXISTS (SELECT 1 FROM hx_apps current WHERE current.id = ?9 AND current.org_id = ?5 AND current.version = ?10${actorId !== undefined ? ` AND current.deleted_at IS NULL AND EXISTS(SELECT 1 FROM memberships m WHERE m.org_id=current.org_id AND m.user_github_id=?12 AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest' AND (current.created_by=?12 OR EXISTS(SELECT 1 FROM hx_app_person_access p WHERE p.org_id=current.org_id AND p.app_id=current.id AND p.user_github_id=?12 AND p.permission='edit') OR (NOT EXISTS(SELECT 1 FROM hx_app_person_access p WHERE p.org_id=current.org_id AND p.app_id=current.id AND p.user_github_id=?12) AND COALESCE((SELECT visibility FROM hx_app_access x WHERE x.org_id=current.org_id AND x.app_id=current.id),'workspace')='workspace' AND LOWER(TRIM(m.role)) IN ('owner','admin'))))` : ""})
      AND (?11='[]' OR NOT EXISTS (SELECT 1 FROM hx_personal_views p, json_each(p.settings,'$.views') v, json_each(?11) incoming
        WHERE p.org_id=?5 AND p.app_id=?9 AND json_extract(v.value,'$.id')=incoming.value))`, binds: [id, app.version, JSON.stringify(introducedIds(normalizeDefinition(definition ?? app.definition,planned.columns))), ...(actorId !== undefined ? [String(actorId)] : [])] }));
    if (schema.error) return schema;
    table = schema.table;
  }
  const def = normalizeDefinition(definition ?? app.definition, table.columns);
  // A personal ID belongs to its owner's settings. A new shared view may not
  // take the same ID, even if another user's settings are not visible here.
  // The SQL check below runs with the versioned write to fence concurrent
  // personal-view creation. Already-shared legacy IDs are preserved.
  const introducedPersonalIds=introducedIds(def);
  if (app.definition.custom) def.custom = app.definition.custom;
  const next = {
    name: name !== undefined ? String(name).trim().slice(0, 80) || app.name : app.name,
    description: description !== undefined ? String(description).slice(0, 300) : app.description,
    icon: icon !== undefined ? String(icon).slice(0, 8) : app.icon,
  };
  const version = app.version + 1;
  const at = now();
  // One D1 transaction, in order: the table (only while the app is still
  // this version), the app (only when the table was written, if it was to
  // be), then the version's snapshot (only when the app was).
  const results = await db.batch([
    ...(schema ? [schema.statement] : []),
    db.prepare(`UPDATE hx_apps SET name = ?1, description = ?2, icon = ?3, definition = ?4, version = ?5, updated_at = ?6 WHERE id = ?7 AND org_id = ?8 AND version = ?9${schema ? " AND changes() = 1" : ""}
      AND (?10='[]' OR NOT EXISTS (SELECT 1 FROM hx_personal_views p, json_each(p.settings,'$.views') v, json_each(?10) incoming
        WHERE p.org_id=?8 AND p.app_id=?7 AND json_extract(v.value,'$.id')=incoming.value))
      ${actorId !== undefined ? `AND EXISTS(SELECT 1 FROM hx_apps current JOIN memberships m ON m.org_id=current.org_id AND m.user_github_id=?11 AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'
        LEFT JOIN hx_app_access access ON access.org_id=current.org_id AND access.app_id=current.id
        LEFT JOIN hx_app_person_access person ON person.org_id=current.org_id AND person.app_id=current.id AND person.user_github_id=?11
        WHERE current.org_id=?8 AND current.id=?7 AND current.deleted_at IS NULL AND (current.created_by=?11 OR person.permission='edit'
          OR (person.user_github_id IS NULL AND COALESCE(access.visibility,'workspace')='workspace' AND LOWER(TRIM(m.role)) IN ('owner','admin'))))` : ""}`)
      .bind(next.name, next.description, next.icon, JSON.stringify(def), version, at, id, orgId, app.version, JSON.stringify(introducedPersonalIds), ...(actorId !== undefined ? [String(actorId)] : [])),
    db.prepare("INSERT INTO hx_app_versions (app_id, org_id, version, definition, note, created_by, created_at) SELECT ?1, ?7, ?2, ?3, ?4, ?5, ?6 WHERE changes() = 1")
      .bind(id, version, JSON.stringify({ name: next.name, tableName: table.name, columns: table.columns, ...def }), note ? String(note).slice(0, 200) : null, String(by), at, orgId),
  ]);
  if (!results[schema ? 1 : 0].meta?.changes) return { error: actorId !== undefined ? "Your access or the app changed. Reload before saving." : "This app changed. Reload before saving.", status: 409 };
  return { app: await getApp(db, orgId, id) };
}

export async function listVersions(db, orgId, id, beforeVersion) {
  const app = await getApp(db, orgId, id);
  if (!app) return { error: "No such app.", status: 404 };
  const pageSize = 50;
  const cursor = beforeVersion === undefined ? Number.MAX_SAFE_INTEGER : Number(beforeVersion);
  if (!Number.isSafeInteger(cursor) || cursor < 1) return { error: 'Invalid version cursor.', status: 400 };
  const { results: pageRows = [] } = await db.prepare(`SELECT v.version,v.definition,v.note,v.created_by,v.created_at,
      COALESCE(pu.name,pu.login) AS published_by_name FROM hx_app_versions v
    LEFT JOIN users pu ON pu.github_id=json_extract(v.definition,'$.custom.publishedBy')
    WHERE v.app_id=?1 AND v.org_id=?2 AND v.version<?3 ORDER BY v.version DESC LIMIT ?4`)
    .bind(id,orgId,cursor,pageSize+1).all();
  const hasMore=pageRows.length>pageSize;
  const results=pageRows.slice(0,pageSize);
  const [publishApprovals,commitApprovals,publishEvents,unpublishVersions]=await Promise.all([
    db.prepare(`SELECT a.id,a.draft_version AS version,a.requested_by AS requestedBy,a.reviewer_id AS reviewerId,
        a.status,a.created_at AS createdAt,a.reviewed_at AS reviewedAt,a.consumed_at AS consumedAt,
        COALESCE(requester.name,requester.login) AS requestedByName,COALESCE(reviewer.name,reviewer.login) AS reviewerName
      FROM hx_app_publish_approvals a LEFT JOIN users requester ON requester.github_id=a.requested_by
      LEFT JOIN users reviewer ON reviewer.github_id=a.reviewer_id WHERE a.org_id=?1 AND a.app_id=?2
        AND a.draft_version IN (SELECT version FROM hx_app_versions WHERE org_id=?1 AND app_id=?2 AND version<?3 ORDER BY version DESC LIMIT 50)
      ORDER BY a.created_at DESC`).bind(orgId,id,cursor).all(),
    db.prepare(`SELECT a.id,a.app_version AS version,a.requested_by AS requestedBy,a.reviewer_id AS reviewerId,
        a.status,a.created_at AS createdAt,a.reviewed_at AS reviewedAt,a.consumed_at AS consumedAt,
        COALESCE(requester.name,requester.login) AS requestedByName,COALESCE(reviewer.name,reviewer.login) AS reviewerName
      FROM hx_app_commit_approvals a LEFT JOIN users requester ON requester.github_id=a.requested_by
      LEFT JOIN users reviewer ON reviewer.github_id=a.reviewer_id WHERE a.org_id=?1 AND a.app_id=?2
        AND a.app_version IN (SELECT version FROM hx_app_versions WHERE org_id=?1 AND app_id=?2 AND version<?3 ORDER BY version DESC LIMIT 50)
      ORDER BY a.created_at DESC`).bind(orgId,id,cursor).all(),
    // Release status spans every page. Read compact event columns instead of
    // materializing every full App definition and its potentially large HTML.
    db.prepare(`SELECT version,json_extract(definition,'$.custom.publishedAt') AS published_at,
        json_extract(definition,'$.custom.publishedCommit.sha') AS commit_sha
      FROM hx_app_versions WHERE org_id=?1 AND app_id=?2
        AND (note='Custom app: publish' OR note LIKE 'GitHub commit:%' OR note LIKE 'Custom app: GitHub commit:%')
        AND json_type(definition,'$.custom.published')='text' ORDER BY version`).bind(orgId,id).all(),
    db.prepare(`SELECT version FROM hx_app_versions WHERE org_id=?1 AND app_id=?2
      AND note='Custom app: unpublish' AND json_type(definition,'$.custom.published') IS NULL`).bind(orgId,id).all(),
  ]);
  const snapshots=results.map(row=>{let definition={};try{definition=JSON.parse(row.definition||'{}')}catch{}return{row,custom:definition.custom||{}}});
  const events=publishEvents.results||[],stops=unpublishVersions.results||[];
  const currentCustom=app.definition?.custom||{};
  const currentPublished=typeof currentCustom.published==='string'&&currentCustom.published.trim().length>0;
  const releaseTimes=[...new Set([...snapshots.map(({custom})=>custom.publishedAt),currentCustom.publishedAt].filter(value=>typeof value==='string'))];
  let releaseIdentityEvents=[];
  if(releaseTimes.length){
    const placeholders=releaseTimes.map(()=>'?').join(',');
    const {results=[]}=await db.prepare(`SELECT version,json_extract(definition,'$.custom.publishedAt') AS published_at,
        json_extract(definition,'$.custom.published') AS published,json_extract(definition,'$.custom.publishedCommit.sha') AS commit_sha
      FROM hx_app_versions WHERE org_id=? AND app_id=? AND json_extract(definition,'$.custom.publishedAt') IN (${placeholders})
        AND (note='Custom app: publish' OR note LIKE 'GitHub commit:%' OR note LIKE 'Custom app: GitHub commit:%')
        AND json_type(definition,'$.custom.published')='text'`).bind(orgId,id,...releaseTimes).all();
    releaseIdentityEvents=results;
  }
  const approvalsByVersion=new Map();
  for(const{rows=[],kind}of[{rows:publishApprovals.results||[],kind:'inline'},{rows:commitApprovals.results||[],kind:'github-commit'}])for(const approval of rows){
    const version=Number(approval.version);if(!approvalsByVersion.has(version))approvalsByVersion.set(version,[]);
    approvalsByVersion.get(version).push({kind,status:approval.consumedAt||approval.status==='published'?'published':approval.status,
      requestedBy:approval.requestedBy,requestedByName:approval.requestedByName||approval.requestedBy,reviewerId:approval.reviewerId||null,
      reviewerName:approval.reviewerName||approval.reviewerId||null,requestedAt:approval.createdAt,reviewedAt:approval.reviewedAt||null});
  }
  const versions=snapshots.map(({row,custom})=>{
    const published=typeof custom.published==='string'&&custom.published.trim().length>0,commit=custom.publishedCommit;
    let release=null,releaseEvent=null;
    if(published){
      const event=releaseIdentityEvents.filter(candidate=>Number(candidate.version)<=Number(row.version)&&candidate.published_at===custom.publishedAt&&candidate.published===custom.published&&(candidate.commit_sha||null)===(commit?.sha||null)).sort((a,b)=>Number(b.version)-Number(a.version))[0];
      const releaseVersion=Number(event?.version||row.version);
      const sameAsCurrent=currentPublished&&currentCustom.publishedAt===custom.publishedAt&&(currentCustom.publishedCommit?.sha||null)===(commit?.sha||null);
      const currentEvent=sameAsCurrent?releaseIdentityEvents.filter(candidate=>Number(candidate.version)<=Number(app.version)&&candidate.published_at===currentCustom.publishedAt&&candidate.published===currentCustom.published&&(candidate.commit_sha||null)===(currentCustom.publishedCommit?.sha||null)).sort((a,b)=>Number(b.version)-Number(a.version))[0]:null;
      const isCurrentRelease=Boolean(currentEvent&&releaseVersion===Number(currentEvent.version));
      const replaced=events.some(candidate=>Number(candidate.version)>releaseVersion&&Number(candidate.version)<=Number(app.version));
      const stopped=!replaced&&stops.some(({version})=>Number(version)>releaseVersion&&Number(version)<=Number(app.version));
      release={publishedAt:typeof custom.publishedAt==='string'?custom.publishedAt:row.created_at,publishedBy:typeof custom.publishedBy==='string'?custom.publishedBy:row.created_by,
        publishedByName:row.published_by_name||null,source:typeof commit?.sha==='string'?'github-commit':'inline',...(typeof commit?.sha==='string'?{commitSha:commit.sha}:{}),
        current:isCurrentRelease,status:isCurrentRelease?'current':stopped?'stopped':'replaced',version:releaseVersion,isReleaseVersion:Number(row.version)===releaseVersion};
    }else if(row.note==='Custom app: unpublish')releaseEvent={type:'unpublished',at:row.created_at,by:row.created_by};
    const approvals=approvalsByVersion.get(Number(row.version))||[];
    return{version:row.version,note:row.note,createdBy:row.created_by,createdAt:row.created_at,release,...(releaseEvent?{releaseEvent}:{}),...(approvals.length?{approvals}:{})};
  });
  return{versions,...(hasMore?{nextCursor:String(results.at(-1)?.version||'')}: {})};
}

/// Go back to an earlier version — as a new version, so nothing is lost.
export async function restoreVersion(db, orgId, id, version, by, actorId) {
  const row = await db.prepare("SELECT definition FROM hx_app_versions WHERE app_id = ?1 AND org_id = ?2 AND version = ?3").bind(id, orgId, Number(version)).first();
  if (!row) return { error: "No such version.", status: 404 };
  const old = parse(row.definition, {});
  return updateApp(db, orgId, id, { name: old.name, tableName: old.tableName, columns: old.columns, definition: { views: old.views }, note: `Restored version ${version}` }, by, actorId);
}

export async function deleteApp(db, orgId, id) {
  const app = await getApp(db, orgId, id);
  if (!app) return { error: "No such app.", status: 404 };
  await db.batch([
    // Keep the app row and every data/version table as workspace content.
    // Keep bindings as tombstones so removed managed automations cannot run.
    db.prepare("UPDATE hx_workflows SET enabled=0,next_run_at=NULL WHERE org_id=?2 AND id IN (SELECT workflow_id FROM hx_app_automation_bindings WHERE org_id=?2 AND app_id=?1)").bind(id,orgId),
    db.prepare("DELETE FROM hx_app_links WHERE app_id = ?1 AND org_id = ?2").bind(id, orgId),
    db.prepare("UPDATE hx_apps SET deleted_at=?3,updated_at=?3 WHERE id=?1 AND org_id=?2 AND deleted_at IS NULL").bind(id, orgId, now()),
    db.prepare("UPDATE hx_app_public_shares SET revoked_at=?3 WHERE org_id=?1 AND app_id=?2 AND revoked_at IS NULL").bind(orgId,id,now()),
  ]);
  return { deleted: true, retained: true };
}

// Archived app inventory contains metadata only; owners see their apps and
// workspace admins may see every archived app. Data remains behind the same
// app/table access checks until an authorized restore clears the tombstone.
export async function listArchivedApps(db, orgId, userId) {
  const { results = [] } = await db.prepare(`SELECT a.id,a.name,a.description,a.icon,a.version,a.created_by,a.deleted_at
    FROM hx_apps a JOIN memberships m ON m.org_id=a.org_id AND m.user_github_id=?2
    WHERE a.org_id=?1 AND a.deleted_at IS NOT NULL
      AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'
      AND (a.created_by=?2 OR LOWER(TRIM(COALESCE(m.role,''))) IN ('owner','admin'))
      AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.org_id=a.org_id AND d.purge_started_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM workspace_tombstones t WHERE t.org_id=a.org_id)
    ORDER BY a.deleted_at DESC,a.id`).bind(orgId,String(userId)).all();
  return (results || []).map(row => ({id:row.id,name:row.name,description:row.description||'',icon:row.icon||'📋',version:row.version,createdBy:row.created_by,archivedAt:row.deleted_at}));
}

export async function restoreArchivedApp(db, orgId, id, userId, expectedArchivedAt) {
  const expected = typeof expectedArchivedAt === 'string' ? expectedArchivedAt : '';
  if (!expected) return {error:'Reload the archive before restoring this app.',status:400};
  const canRestore = `EXISTS(SELECT 1 FROM memberships m WHERE m.org_id=?2 AND m.user_github_id=?4
    AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'
    AND (hx_apps.created_by=?4 OR LOWER(TRIM(COALESCE(m.role,''))) IN ('owner','admin')))`;
  const restoredAt=now();
  const result=await db.prepare(`UPDATE hx_apps SET deleted_at=NULL,updated_at=?5
    WHERE org_id=?2 AND id=?1 AND deleted_at=?3 AND ${canRestore}
      AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.org_id=?2 AND d.purge_started_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM workspace_tombstones t WHERE t.org_id=?2)`).bind(id,orgId,expected,String(userId),restoredAt).run();
  if(result.meta?.changes) return {restored:true,app:await getApp(db,orgId,id)};
  const visible=await db.prepare(`SELECT 1 FROM hx_apps a JOIN memberships m ON m.org_id=a.org_id AND m.user_github_id=?3
    WHERE a.org_id=?1 AND a.id=?2 AND a.deleted_at IS NOT NULL
      AND LOWER(TRIM(COALESCE(m.role,'guest')))!='guest'
      AND (a.created_by=?3 OR LOWER(TRIM(COALESCE(m.role,''))) IN ('owner','admin'))`).bind(orgId,id,String(userId)).first();
  return visible ? {error:'This app was already restored or the archive changed. Reload and try again.',status:409} : {error:'No such archived app.',status:404};
}

export async function linkApp(db, orgId, id, channel, by) {
  const key = String(channel || "").trim().slice(0, 200);
  if (!key) return { error: "channel is required" };
  const authority = conversationWriteAuthority('?2', '?3', '?4');
  const result = await db.prepare(`INSERT OR IGNORE INTO hx_app_links (app_id, org_id, channel, created_by, created_at)
    SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${authority}`)
    .bind(id, orgId, key, String(by), now()).run();
  if (!result.meta?.changes) {
    const existing = await db.prepare(`SELECT 1 FROM hx_app_links WHERE app_id=?1 AND org_id=?2 AND channel=?3 AND ${authority}`)
      .bind(id, orgId, key, String(by)).first();
    if (!existing) return { error: "No such room.", status: 404 };
  }
  return { linked: true };
}

export async function unlinkApp(db, orgId, id, channel) {
  await db.prepare("DELETE FROM hx_app_links WHERE app_id = ?1 AND org_id = ?2 AND channel = ?3").bind(id, orgId, String(channel)).run();
  return { unlinked: true };
}

/// Move one navigation link atomically. Both room grants and the exact source
/// link revision are checked in the UPDATE that changes the link's channel.
export async function moveAppLink(db, orgId, id, source, destination, by, expectedCreatedAt) {
  const from=String(source||'').trim().slice(0,200), to=String(destination||'').trim().slice(0,200);
  if(!from||!to||from===to||typeof expectedCreatedAt!=='string'||!expectedCreatedAt)return {error:'A source, destination, and current link revision are required.',status:400};
  const sourceAuthority=conversationWriteAuthority('?1','?3','?6');
  const destinationAuthority=conversationWriteAuthority('?1','?4','?6');
  const movedAt=now();
  const result=await db.prepare(`UPDATE hx_app_links SET channel=?4,created_by=?6,created_at=?7
    WHERE org_id=?1 AND app_id=?2 AND channel=?3 AND created_at=?5
      AND EXISTS(SELECT 1 FROM hx_apps a WHERE a.org_id=?1 AND a.id=?2 AND a.deleted_at IS NULL)
      AND ${sourceAuthority} AND ${destinationAuthority}
      AND NOT EXISTS(SELECT 1 FROM hx_app_links existing WHERE existing.org_id=?1 AND existing.app_id=?2 AND existing.channel=?4)`)
    .bind(orgId,id,from,to,expectedCreatedAt,String(by),movedAt).run();
  if(result.meta?.changes)return {moved:true,channel:to,createdAt:movedAt};
  return {error:'The app link, room access, or destination changed. Reload and try again.',status:409};
}

/// The app with computed views, or the data needed to draw a directory card.
export async function renderApp(db, orgId, id, { card = false } = {}) {
  const app = await getApp(db, orgId, id);
  if (!app) return { error: "No such app.", status: 404 };
  const table = await getTable(db, orgId, app.tableId);
  if (!table) return { error: "No such table.", status: 404 };
  // Custom frames and relation labels can use rows beyond the six visible
  // in a plain card. Decide from the app and schema read for this request.
  const plainCard = card && !app.definition.custom?.published && !table.columns.some(column => column.type === "relation");
  const rows = await listOrderedTableRows(db, orgId, table.id, plainCard ? 6 : MAX_ROWS);
  const { results: links } = await db.prepare("SELECT channel,created_at AS createdAt FROM hx_app_links WHERE app_id = ?1 AND org_id = ?2").bind(id, orgId).all();
  app.channels = (links || []).map((l) => l.channel);
  app.channelLinkVersions = Object.fromEntries((links || []).map(link=>[link.channel,link.createdAt]));
  return { app, table, rows, views: plainCard ? [] : app.definition.views.map((v) => computeView(v, table, rows)) };
}

const VIEW_TERMS = {
  board: '\\b(?:board|kanban|pipeline)\\b|ボード|カンバン|パイプライン',
  metrics: '\\b(?:dashboard|analytics|metrics|reports?|charts?|kpis?)\\b|ダッシュボード|分析|集計|レポート|グラフ|KPI',
  calendar: '\\bcalendar\\b|カレンダー',
};

function viewIntent(prompt, pattern) {
  const positive = new RegExp(pattern, 'iu');
  const clause = String(prompt).split(/[、。,，.!！?？;；\n]+/u).filter(part => positive.test(part)).at(-1);
  if (!clause) return {mentioned:false, excluded:false};
  const negative = new RegExp(`(?:\\b(?:no|without|exclude|avoid|omit|remove)\\s+(?:a\\s+|the\\s+)?(?:${pattern})|\\b(?:do not|don't|never)\\s+(?:add|use|create|show|include)\\s+(?:a\\s+|the\\s+)?(?:${pattern})|(?:${pattern})\\s*(?:は|を|が|の)?\\s*(?:不要|いらな|要らな|なし|無し|なく|ない|無い|省い|省く|外し|外す|除い|除く|非表示|作らな|作成しな|追加しな|使わな|使わず|含めな|表示しな|必要ない|必要ありません|(?:is\\s+)?not\\s+(?:needed|required)|omitted|excluded|removed))`, 'iu');
  return {mentioned:true, excluded:negative.test(clause)};
}

/// The model-free tracker can recognize a few common view requests. A model's
/// structured result is handled separately so richer requests are not discarded.
function requestedAppViews(prompt, candidates, columns = []) {
  const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(prompt);
  const tableName = japanese ? "すべて" : "All";
  const requested = type => {const intent = viewIntent(prompt, VIEW_TERMS[type]); return intent.mentioned && !intent.excluded;};
  const wantsBoard = requested('board');
  const wantsMetrics = requested('metrics');
  const wantsCalendar = requested('calendar');
  const source = Array.isArray(candidates) ? candidates : [];
  // A template's first table can have its own filters (for example, open
  // invoices). Do not silently apply those filters to a different request.
  const table = { type: "table", name: tableName };
  const asksForDateOrder = /(?:期限|期日|due(?: date)?|deadline)[^、。,，.!！?？;；\n]{0,20}(?:順|並べ替|ソート|sort|order)|(?:sort|order)[^、。,，.!！?？;；\n]{0,20}(?:due|deadline)/iu.test(prompt);
  const dateColumn = columns.find(column => ['date', 'datetime'].includes(column.type) && /due|deadline|期限|期日|日時/iu.test(column.name)) || columns.find(column => ['date', 'datetime'].includes(column.type));
  if (asksForDateOrder && dateColumn) table.sort = `${/降順|新しい順|descending|newest first|latest first/iu.test(prompt) ? '-' : ''}${dateColumn.name}`;
  const extras = [];
  if (wantsBoard) {
    const board = source.find(view => view?.type === "board");
    const groupColumn = columns.find(column => column.type === "select");
    if (board) extras.push(board);
    else if (groupColumn) extras.push({ type: "board", name: japanese ? "ボード" : "Board", groupBy: groupColumn.name });
  }
  if (wantsMetrics) extras.push(source.find(view => view?.type === "metrics") || { type: "metrics", name: japanese ? "集計" : "Summary", metrics: [{ label: japanese ? "レコード数" : "Records", op: "count" }] });
  if (wantsCalendar) {
    const calendar = source.find(view => view?.type === "calendar");
    if (calendar) extras.push(calendar);
  }
  if (wantsCalendar && !extras.some(view => view.type === "calendar")) {
    const dateColumn = columns.find(column => ['date', 'datetime'].includes(column.type));
    if (dateColumn) extras.push({ type: "calendar", name: japanese ? "カレンダー" : "Calendar", dateColumn: dateColumn.name, timeZone: 'UTC' });
  }
  return [table, ...extras];
}

// Example rows are real workspace data. Only the explicit count in the
// creation form or API can opt in; language-model guesses cannot create rows.
export function requestedSampleRows(sample, columns, sampleCount = 0) {
  if (!Number.isSafeInteger(sampleCount) || sampleCount <= 0 || !Array.isArray(sample)) return [];
  const limit = Math.min(20, sampleCount);
  const normalized = normalizeColumns(columns).columns || [];
  const safe = normalized.filter(column => column.type !== 'person');
  const names = new Set(safe.map(column => column.name.toLowerCase()));
  const ids = new Set(safe.map(column => column.id));
  const people = new Set(normalized.filter(column => column.type === 'person').flatMap(column => [column.name.toLowerCase(), column.id.toLowerCase()]));
  return sample.filter(row => row && typeof row === 'object' && !Array.isArray(row)).slice(0, 20)
    .map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !people.has(key.toLowerCase()) && (ids.has(key) || names.has(key.toLowerCase())))))
    .filter(row => Object.keys(row).length > 0).slice(0, limit);
}

/// A spec from a sentence. A model, when there is one, may design any table;
/// it answers in JSON and the answer is validated like any other input.
/// Without a model, or when its answer does not hold up, the closest
/// template is used — "an invoice tracker for #ops" always gets an app.
export async function specFromPrompt(prompt, { complete, modelRequest, guidelines = '', sampleCount = 0 } = {}) {
  const text = String(prompt || "").trim().slice(0, 4000);
  if (!text) return { error: "Say what the app is for." };
  if (complete) {
    try {
      const raw = await complete(
        [
          "Design a small internal business app as JSON, nothing else.",
          'Shape: {"name": app title string, "tableName": primary table label string, "icon": one emoji, "description": string, "columns": [{"name": string, "type": "text"|"number"|"date"|"datetime"|"select"|"checkbox"|"url"|"person"|"email", "options"?: string[]}],',
          '"viewPolicy": "default"|"requested", "views": [{"type": "table"|"board"|"metrics"|"calendar", "dateColumn"?: column name (date or datetime), "timeZone"?: IANA timezone, "name": string, "groupBy"?: column name, "sort"?: column name or "-name", "metrics"?: [{"label": string, "op": "count"|"sum"|"avg", "column"?: column name}]}], "sample"?: [object keyed by column name]}',
          "Set viewPolicy to default when the request does not specify views, filters, grouping or ordering; use one unfiltered table view named すべて (Japanese) or All (English). Otherwise set it to requested and honor the requested view types, number, names, filters, ordering and exclusions.",
          `The user selected a maximum of ${sampleCount} example rows. Return at most that many in sample; return none when the maximum is zero. Do not invent workspace members.`,
          "At most 10 columns. A board needs a select column to group by. Name things in the language of the request. Keep the app title and primary table label distinct when the request implies they have different names; the table label should be concise and natural for the records users add. Use type person for internal owners, assignees, reviewers, interviewers and approvers so users select workspace members; do not model those as free text unless the request explicitly asks for that field to be free text.",
        ].join("\n"),
        typeof modelRequest === 'string' ? modelRequest : text,
      );
      const spec = JSON.parse(String(raw).replace(/^```(?:json)?|```$/gm, "").trim());
      if (spec && Array.isArray(spec.columns) && spec.columns.length && spec.name) {
        // Give internal assignees a real workspace-member picker even when
        // the model falls back to a generic text column.
        const columns = normalizeMemberFields(text, spec.columns.slice(0, 10), {guidelines});
        const explicitViewHint = /ボード|カンバン|カレンダー|ダッシュボード|ビュー|カード表示|並べ替|ソート|絞り込|フィルタ|グループ|(?:期限|期日|日付|状態|担当|進捗|優先度)[^、。,，.!！?？;；\n]{0,8}(?:順|別|毎|ごと)|\b(?:board|kanban|calendar|dashboard|view|views|filter|sort|group|order)\b/iu.test(text);
        const candidates = spec.viewPolicy === 'default' && !explicitViewHint ? [] : (Array.isArray(spec.views) ? spec.views : [])
          .filter(view => VIEW_TYPES.includes(view?.type) && !(VIEW_TERMS[view.type] && viewIntent(text, VIEW_TERMS[view.type]).excluded));
        if (candidates.length > 12) return {error: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text) ? 'アプリのビューは最大12件です。数を減らして再試行してください。' : 'An app can have at most 12 views. Reduce the number and try again.'};
        const views = candidates.map(({id, ...view}) => view);
        if (!views.length) views.push({type: 'table', name: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text) ? 'すべて' : 'All'});
        const normalized = normalizeColumns(columns);
        if (normalized.error) return {error: normalized.error};
        for (const view of views) {
          if (!['board','calendar'].includes(view.type)) continue;
          const type = view.type === 'board' ? 'select' : null;
          const ref = view.type === 'board' ? view.groupBy : view.dateColumn;
          const accepted = view.type === 'board' ? ['select'] : ['date', 'datetime'];
          const column = ref ? normalized.columns.find(item => item.id === ref || item.name.toLowerCase() === String(ref).toLowerCase()) : normalized.columns.find(item => accepted.includes(item.type));
          if (!column || !accepted.includes(column.type)) {
            const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text);
            return {error: view.type === 'board'
              ? japanese ? '生成されたボードには、グループ化できる選択肢フィールドが必要です。依頼に項目を追加して再試行してください。' : 'The generated board needs a select field for grouping. Add one to the request and try again.'
              : japanese ? '生成されたカレンダーには日付フィールドまたは日時フィールドが必要です。依頼に日付項目を追加して再試行してください。' : 'The generated calendar needs a date or datetime field. Add one to the request and try again.'};
          }
        }
        return { spec: { name: spec.name, tableName: typeof spec.tableName === "string" && spec.tableName.trim() ? spec.tableName.trim().slice(0, 80) : spec.name, icon: spec.icon, description: spec.description, columns, definition: { views }, sample: requestedSampleRows(spec.sample, columns, sampleCount) }, source: "model" };
      }
    } catch { /* fall through to a template */ }
  }
  const id = matchTemplate(text) || "tracker";
  const t = TEMPLATES[id];
  const room = text.match(/#([\p{L}\p{N}_-]+)/u)?.[1];
  return {
    spec: { name: t.name, tableName: t.tableName || t.name, icon: t.icon, description: t.description, columns: t.columns, definition: { views: requestedAppViews(text, t.views, t.columns) }, template: id, sample: requestedSampleRows(t.sample, t.columns, sampleCount) },
    source: "template",
    room: room || null,
  };
}
