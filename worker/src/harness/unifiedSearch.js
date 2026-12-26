import { parseQuery } from '../channels.js';
import { requestContext } from '../requestContext.js';
import { fileScopeAuthority } from './fileAuthority.js';
import { downloadFileVersion } from './fileDownload.js';
import { mayReadAppRows } from './resourceAccess.js';

// The palette asks for a small, bounded set of content matches. The existing
// message search remains its own API and its response is deliberately untouched.
const FILE_SCAN = 25;
const FILE_RESULTS = 8;
const FILE_BYTES = 128 * 1024;
const FILE_READ_CONCURRENCY = 5;
const ROWS_PER_APP = 11;
const RECORD_RESULTS = 8;
const TEXT_TYPES = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values',
  'application/json', 'application/yaml', 'text/yaml', 'application/xml',
  'text/xml',
]);

const escapeLike = (value) => `%${String(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const decodeText = (bytes) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
};
const safeSnippet = (text, needle, max = 160) => {
  const normalized = String(text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const at = normalized.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  const start = Math.max(0, Math.min(at < 0 ? 0 : at - 55, normalized.length - max));
  return `${start ? '…' : ''}${normalized.slice(start, start + max)}${start + max < normalized.length ? '…' : ''}`;
};
const stringValues = (value, out = []) => {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out.push(String(value));
  else if (Array.isArray(value)) for (const item of value) stringValues(item, out);
  return out;
};
const recordMatches = (data, columns, needle) => {
  const matches = [];
  for (const column of columns) {
    if (!column || column.type === 'relation') continue;
    for (const text of stringValues(data?.[column.id])) if (text.toLocaleLowerCase().includes(needle.toLocaleLowerCase())) matches.push(`${column.name}: ${text}`);
  }
  return matches;
};
const validCursor = (value, fields) => {
  if (!value || typeof value !== 'string' || value.length > 500) return null;
  try {
    const cursor = JSON.parse(value);
    return cursor && fields.every((field) => typeof cursor[field] === 'string' && cursor[field].length > 0 && cursor[field].length <= 200) ? cursor : null;
  } catch { return null; }
};

function contentQuery(raw) {
  const q = parseQuery(raw);
  // Keep Slack filters scoped to message results. Resource search runs only on
  // an ordinary text query, so `from:`, `in:`, and `has:file` keep their meaning.
  if (!q.text || q.phrases.length || q.not.length || q.from || q.in || q.to || q.before || q.after || q.on || q.during || q.hasList.length || q.isList.length) return null;
  return q.text.trim().slice(0, 120);
}

async function readFileBatch(budget, candidates, read) {
  while (budget.active === FILE_READ_CONCURRENCY) {
    await (budget.ready ??= Promise.withResolvers()).promise;
  }
  const batch = candidates.slice(0, FILE_READ_CONCURRENCY - budget.active);
  budget.active += batch.length;
  try {
    const settled = await Promise.allSettled(batch.map(read));
    return settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  } finally {
    budget.active -= batch.length;
    budget.ready?.resolve();
    budget.ready = null;
  }
}

async function searchFiles(env, orgId, userId, needle, cursorRaw, roomChannel = null) {
  const cursor = validCursor(cursorRaw, ['updatedAt', 'id']);
  const { results = [] } = await env.DB.prepare(`SELECT f.id,f.scope,f.path,f.updated_at,f.current_version,v.content_type,v.size
    FROM hx_workspace_files f
    JOIN hx_workspace_file_versions v ON v.org_id=f.org_id AND v.file_id=f.id AND v.version=f.current_version
    WHERE f.org_id=?1 AND f.current_version>0 AND v.kind='content' AND v.size<=?2
      AND (?4 IS NULL OR f.scope=?4)
      AND lower(v.content_type) IN (${[...TEXT_TYPES].map((_, i) => `?${i + 5}`).join(',')})
      AND ${fileScopeAuthority('f.org_id', 'f.scope', '?3')}
      AND NOT EXISTS(SELECT 1 FROM hx_workspace_file_purges p WHERE p.org_id=v.org_id AND p.file_id=v.file_id AND p.version=v.version)
      AND NOT EXISTS(SELECT 1 FROM media_deletions d WHERE d.key=v.object_key)
      AND (?${TEXT_TYPES.size + 5} IS NULL OR f.updated_at<?${TEXT_TYPES.size + 5} OR (f.updated_at=?${TEXT_TYPES.size + 5} AND f.id>?${TEXT_TYPES.size + 6}))
    ORDER BY f.updated_at DESC,f.id ASC LIMIT ${FILE_SCAN + 1}`)
    .bind(orgId, FILE_BYTES, userId, roomChannel, ...TEXT_TYPES, cursor?.updatedAt ?? null, cursor?.id ?? null).all();
  const candidates = results.slice(0, FILE_SCAN);
  // Overlapping file searches in one request share slots. Another request's
  // storage operations and waiters belong to its own Worker I/O context.
  const context = requestContext.getStore() ?? {};
  const budget = (context.fileSearchReads ??= { active: 0, ready: null });
  const matches = new Map();
  const hits = [];
  const lowerNeedle = needle.toLocaleLowerCase();
  const read = async file => {
    // Versions are immutable. The scan caps their size, and download checks
    // the actual object size, content hash and live ACL around the R2 read.
    let response;
    try { response = await downloadFileVersion(env, { orgId, fileId: file.id, userId, version: file.current_version }); }
    catch { return null; }
    if (!response) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > FILE_BYTES) return null;
    const body = decodeText(bytes);
    if (body === null || !body.toLocaleLowerCase().includes(lowerNeedle)) return null;
    return { id: file.id, version: file.current_version, snippet: safeSnippet(body, needle) };
  };

  for (let offset = 0; offset < candidates.length;) {
    const remaining = FILE_RESULTS + 1 - matches.size;
    const batch = await readFileBatch(budget, candidates.slice(offset, offset + remaining), read);
    offset += batch.length;
    for (const match of batch) if (match) matches.set(match.id, match);
    if (!matches.size || (matches.size <= FILE_RESULTS && offset < candidates.length)) continue;

    // Later reads may outlast an earlier hit's authority or current version.
    // Check every tentative hit together before ending the scan or returning.
    const { results: liveRows = [] } = await env.DB.prepare(`SELECT f.id,f.scope,f.path,f.updated_at,f.current_version
      FROM hx_workspace_files f JOIN hx_workspace_file_versions v ON v.org_id=f.org_id AND v.file_id=f.id AND v.version=f.current_version
      WHERE f.org_id=?1 AND v.kind='content' AND (?3 IS NULL OR f.scope=?3)
       AND (f.id,f.current_version) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?4))
       AND ${fileScopeAuthority('f.org_id', 'f.scope', '?2')}
       AND NOT EXISTS(SELECT 1 FROM hx_workspace_file_purges p WHERE p.org_id=v.org_id AND p.file_id=v.file_id AND p.version=v.version)
       AND NOT EXISTS(SELECT 1 FROM media_deletions d WHERE d.key=v.object_key)`)
      .bind(orgId, userId, roomChannel, JSON.stringify([...matches.values()].map(({ id, version }) => [id, version]))).all();
    const liveById = new Map(liveRows.map(file => [file.id, file]));
    hits.length = 0;
    for (const [id, match] of matches) {
      const live = liveById.get(id);
      if (!live) {
        matches.delete(id);
        continue;
      }
      hits.push({ id, version: live.current_version, name: live.path.split('/').pop() || live.path, scope: live.scope, updatedAt: live.updated_at, snippet: match.snippet });
    }
    if (hits.length > FILE_RESULTS) break;
  }
  const page = hits.slice(0, FILE_RESULTS);
  const hasMore = hits.length > FILE_RESULTS || results.length > FILE_SCAN;
  const lastHit = page.at(-1);
  const scanned = candidates.at(-1);
  const next = hits.length > FILE_RESULTS && lastHit
    ? { updatedAt: lastHit.updatedAt, id: lastHit.id }
    : results.length > FILE_SCAN && scanned ? { updatedAt: scanned.updated_at, id: scanned.id } : null;
  return { files: page.map(({ version: _version, ...file }) => file), roomCandidates: roomChannel ? page : null,
    filesTruncated: hasMore, filesNextCursor: next ? JSON.stringify(next) : null };
}

async function searchRecords(db, orgId, userId, needle, cursorRaw, roomChannel = null) {
  const cursor = validCursor(cursorRaw, ['updatedAt', 'appId', 'rowId']);
  // Enumerate all table-backed apps (bounded by the workspace's 200-table
  // invariant) and authorize before any row query or candidate LIMIT.
  const { results: listed = [] } = await db.prepare(`SELECT a.id AS app_id,a.name AS app_name,a.table_id,t.name AS table_name,t.columns
    FROM hx_apps a JOIN hx_tables t ON t.org_id=a.org_id AND t.id=a.table_id
    WHERE a.org_id=?1 AND (?2 IS NULL OR EXISTS(SELECT 1 FROM hx_app_links l WHERE l.org_id=a.org_id AND l.app_id=a.id AND l.channel=?2))
    ORDER BY a.id ASC`).bind(orgId, roomChannel).all();
  const allowed = [];
  for (const app of listed) if (await mayReadAppRows(db, orgId, app.app_id, app.table_id, userId)) allowed.push(app);
  const apps = allowed;
  const pattern = escapeLike(needle);
  const found = new Map();
  let rowsTruncated = false;
  let lastCandidate = null;
  for (const app of apps) {
    const { results: rows = [] } = await db.prepare(`SELECT id,data,updated_at FROM hx_rows
      WHERE org_id=?1 AND table_id=?2 AND lower(data) LIKE lower(?3) ESCAPE '\\'
       AND (?4 IS NULL OR updated_at<?4 OR (updated_at=?4 AND (?5>?6 OR (?5=?6 AND id>?7))))
      ORDER BY updated_at DESC,id ASC LIMIT ${ROWS_PER_APP + 1}`).bind(orgId, app.table_id, pattern, cursor?.updatedAt ?? null, app.app_id, cursor?.appId ?? null, cursor?.rowId ?? null).all();
    if (rows.length > ROWS_PER_APP) rowsTruncated = true;
    const columns = (() => { try { return JSON.parse(app.columns || '[]'); } catch { return []; } })();
    for (const row of rows.slice(0, ROWS_PER_APP)) {
      const candidate = { updatedAt: row.updated_at, appId: app.app_id, rowId: row.id };
      if (!lastCandidate || candidate.updatedAt < lastCandidate.updatedAt || (candidate.updatedAt === lastCandidate.updatedAt && (candidate.appId > lastCandidate.appId || (candidate.appId === lastCandidate.appId && candidate.rowId > lastCandidate.rowId)))) lastCandidate = candidate;
      let data;
      try { data = JSON.parse(row.data); } catch { continue; }
      const matches = recordMatches(data, columns, needle);
      if (!matches.length) continue;
      // Recheck app/table policy after the bounded SQL scan before exposing
      // even the row id, app name, or a value snippet.
      if (!(await mayReadAppRows(db, orgId, app.app_id, app.table_id, userId))) continue;
      const item = { id: row.id, appId: app.app_id, appName: app.app_name, tableId: app.table_id, tableName: app.table_name, rowId: row.id, updatedAt: row.updated_at, snippet: safeSnippet(matches[0], needle) };
      found.set(row.id, item);
    }
  }
  const records = [...found.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.appId.localeCompare(b.appId) || a.rowId.localeCompare(b.rowId));
  const page = records.slice(0, RECORD_RESULTS);
  const hasMore = rowsTruncated || records.length > RECORD_RESULTS;
  const lastHit = page.at(-1);
  const next = records.length > RECORD_RESULTS && lastHit
    ? { updatedAt: lastHit.updatedAt, appId: lastHit.appId, rowId: lastHit.rowId }
    : rowsTruncated ? lastCandidate : null;
  return { records: page, roomCandidates: roomChannel ? page : null,
    recordsTruncated: hasMore, recordsNextCursor: next ? JSON.stringify(next) : null };
}

async function verifyRoomFiles(env, orgId, userId, roomChannel, candidates) {
  return (await Promise.all((candidates || []).map(async file => {
    const live = await env.DB.prepare(`SELECT f.id,f.scope,f.path,f.updated_at,f.current_version
      FROM hx_workspace_files f JOIN hx_workspace_file_versions v ON v.org_id=f.org_id AND v.file_id=f.id AND v.version=f.current_version
      WHERE f.org_id=?1 AND f.id=?2 AND f.current_version=?3 AND f.scope=?4 AND v.kind='content'
        AND ${fileScopeAuthority('f.org_id', 'f.scope', '?5')}
        AND NOT EXISTS(SELECT 1 FROM hx_workspace_file_purges p WHERE p.org_id=v.org_id AND p.file_id=v.file_id AND p.version=v.version)
        AND NOT EXISTS(SELECT 1 FROM media_deletions d WHERE d.key=v.object_key)`)
      .bind(orgId, file.id, file.version, roomChannel, userId).first();
    return live ? { id: live.id, name: live.path.split('/').pop() || live.path, scope: live.scope, updatedAt: live.updated_at, snippet: file.snippet } : null;
  }))).filter(Boolean);
}

async function verifyRoomRecords(db, orgId, userId, roomChannel, needle, candidates) {
  const pattern = escapeLike(needle);
  return (await Promise.all((candidates || []).map(async item => {
    const live = await db.prepare(`SELECT a.id AS app_id,a.name AS app_name,a.table_id,t.name AS table_name,t.columns,
        r.id AS row_id,r.data,r.updated_at
      FROM hx_app_links l JOIN hx_apps a ON a.org_id=l.org_id AND a.id=l.app_id
      JOIN hx_tables t ON t.org_id=a.org_id AND t.id=a.table_id
      JOIN hx_rows r ON r.org_id=a.org_id AND r.table_id=a.table_id
      WHERE l.org_id=?1 AND l.app_id=?2 AND l.channel=?3 AND a.table_id=?4 AND r.id=?5
        AND lower(r.data) LIKE lower(?6) ESCAPE '\\'`)
      .bind(orgId, item.appId, roomChannel, item.tableId, item.rowId, pattern).first();
    if (!live || !(await mayReadAppRows(db, orgId, item.appId, item.tableId, userId))) return null;
    let currentData, columns;
    try { currentData = JSON.parse(live.data); columns = JSON.parse(live.columns || '[]'); } catch { return null; }
    const matches = recordMatches(currentData, columns, needle);
    return matches.length ? {
      id: live.row_id, appId: live.app_id, appName: live.app_name, tableId: live.table_id,
      tableName: live.table_name, rowId: live.row_id, updatedAt: live.updated_at, snippet: safeSnippet(matches[0], needle),
    } : null;
  }))).filter(Boolean);
}

export async function searchHarnessResources(env, orgId, userId, raw, cursors = {}, roomChannel = null) {
  const needle = contentQuery(raw);
  if (!needle || needle.length < 2) return { files: [], records: [], filesNextCursor: null, recordsNextCursor: null };
  const [fileResult, recordResult] = await Promise.all([
    cursors.skipFiles ? Promise.resolve({ files: [], filesTruncated: false, filesNextCursor: null }) : searchFiles(env, orgId, userId, needle, cursors.file, roomChannel),
    cursors.skipRecords ? Promise.resolve({ records: [], recordsTruncated: false, recordsNextCursor: null }) : searchRecords(env.DB, orgId, userId, needle, cursors.record, roomChannel),
  ]);
  const files = roomChannel ? await verifyRoomFiles(env, orgId, userId, roomChannel, fileResult.roomCandidates) : fileResult.files;
  const records = roomChannel ? await verifyRoomRecords(env.DB, orgId, userId, roomChannel, needle, recordResult.roomCandidates) : recordResult.records;
  return {
    files, filesTruncated: fileResult.filesTruncated, filesNextCursor: fileResult.filesNextCursor,
    records, recordsTruncated: recordResult.recordsTruncated, recordsNextCursor: recordResult.recordsNextCursor,
  };
}
