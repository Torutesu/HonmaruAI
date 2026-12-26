import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";

// Threads you are in, newest reply first; read and unread across devices.

const ORG = "personal:threads";
let toru; let mika; let kenji;
const pending = [];
const ctx = { waitUntil: (promise) => pending.push(promise) };
const call = async (path, token, { method = "GET", body, db = env.DB } = {}) => {
  const response = await worker.fetch(new Request(`https://example.com${path}`, {
    method, headers: { "content-type": "application/json", "x-session-token": token }, body: body ? JSON.stringify(body) : undefined,
  }), { ...env, DB: db }, ctx);
  while (pending.length) await pending.shift();
  return response;
};
const say = async (token, text, parentId) => (await (await call("/channels/messages", token, { method: "POST", body: { orgId: ORG, channel: "b:cafe", body: text, parentId } })).json()).message;
const threads = async (token) => (await (await call(`/channels/threads?orgId=${encodeURIComponent(ORG)}`, token)).json()).threads;
const pause = () => new Promise((r) => setTimeout(r, 5));

test("expiry erases snapshot content without expiring newer shares", async () => {
  const { previewThreadShare, storeThreadShare, setThreadSharePolicy, expireThreadShares } = await import("../src/threadShares.js");
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const root = await say(toru, "Expires from public storage");
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  const now = Date.now();
  const input = { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest };
  const old = await storeThreadShare(env.DB, input, now);
  const fresh = await storeThreadShare(env.DB, input, now + 1000);
  await expireThreadShares(env.DB, now + 7 * 86400000);
  const rows = (await env.DB.prepare("SELECT id,snapshot,revoked_at FROM channel_thread_shares WHERE org_id=?").bind(ORG).all()).results;
  expect(rows.find(row => row.id === old.id)).toMatchObject({ snapshot: "{}", revoked_at: new Date(now + 7 * 86400000).toISOString() });
  expect(JSON.parse(rows.find(row => row.id === fresh.id).snapshot)).toEqual(preview.snapshot);
});

test.each(["root", "reply"])("deleting a %s revokes and erases its public snapshot", async (target) => {
  const { previewThreadShare, storeThreadShare, setThreadSharePolicy, readThreadShare } = await import("../src/threadShares.js");
  const { deleteMessage } = await import("../src/channels.js");
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const root = await say(toru, "Public root");
  const reply = await say(toru, "Remove this content", root.id);
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  const share = await storeThreadShare(env.DB, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest });
  await deleteMessage(env.DB, { orgId: ORG, id: target === "root" ? root.id : reply.id, authorLogin: "toru", withThread: true });
  expect(await readThreadShare(env.DB, share.token)).toBeNull();
  expect((await env.DB.prepare("SELECT snapshot FROM channel_thread_shares WHERE id=?").bind(share.id).first()).snapshot).toBe("{}");
});

test("HTTP sharing requires explicit confirmation and revocation blocks anonymous reads", async () => {
  const { setThreadSharePolicy } = await import("../src/threadShares.js");
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const root = await say(toru, "A reviewed public snapshot");
  const preview = await (await call(`/channels/thread/share-preview?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}`, toru)).json();
  const body = { orgId: ORG, channel: "b:cafe", messageId: root.id, digest: preview.digest };
  expect((await call("/channels/thread/shares", toru, { method: "POST", body })).status).toBe(400);
  const response = await call("/channels/thread/shares", toru, { method: "POST", body: { ...body, confirmPublic: true } });
  expect(response.status).toBe(201);
  const share = await response.json();
  const listUrl = `/channels/thread/shares?orgId=${encodeURIComponent(ORG)}&messageId=${root.id}`;
  const owned = await (await call(listUrl, toru)).json();
  expect(owned.shares.map(item => item.id)).toEqual([share.id]);
  expect(JSON.stringify(owned)).not.toContain(share.token);
  expect((await (await call(listUrl, mika)).json()).shares).toEqual([]);
  const publicUrl = `/channels/shared/${share.token}`;
  const opened = await worker.fetch(new Request(`https://example.com${publicUrl}`), env, ctx);
  expect(opened.status).toBe(200);
  expect(opened.headers.get("cache-control")).toBe("no-store");
  expect(opened.headers.get("x-robots-tag")).toContain("noindex");
  expect((await opened.json()).snapshot).toEqual(preview.snapshot);
  expect((await call("/channels/thread/shares", mika, { method: "DELETE", body: { orgId: ORG, id: share.id } })).status).toBe(404);
  expect((await call("/channels/thread/shares", toru, { method: "DELETE", body: { orgId: ORG, id: share.id } })).status).toBe(200);
  expect((await worker.fetch(new Request(`https://example.com${publicUrl}`), env, ctx)).status).toBe(404);
});

test("shared snapshots expire and stop being readable after source access changes", async () => {
  const { previewThreadShare, storeThreadShare, readThreadShare, setThreadSharePolicy } = await import("../src/threadShares.js");
  const root = await say(toru, "Fixed public content");
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  const now = Date.now();
  const share = await storeThreadShare(env.DB, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest }, now);
  expect((await readThreadShare(env.DB, share.token, now)).snapshot).toEqual(preview.snapshot);
  expect(await readThreadShare(env.DB, share.token, now + 7 * 86400000)).toBeNull();
  expect(await readThreadShare(env.DB, "not-a-token", now)).toBeNull();
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(ORG).run();
  expect(await readThreadShare(env.DB, share.token, now)).toBeNull();
  await env.DB.prepare("UPDATE businesses SET private=0 WHERE org_id=?1 AND slug='cafe'").bind(ORG).run();
  expect(await readThreadShare(env.DB, share.token, now)).toBeNull();
  const second = await storeThreadShare(env.DB, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest }, now);
  await env.DB.prepare("DELETE FROM memberships WHERE org_id=?1 AND user_github_id='6601'").bind(ORG).run();
  expect(await readThreadShare(env.DB, second.token, now)).toBeNull();
});

test("sharing refuses a policy change between review and insertion", async () => {
  const { previewThreadShare, storeThreadShare, setThreadSharePolicy } = await import("../src/threadShares.js");
  const root = await say(toru, "Reviewed request");
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const racing = { prepare(sql) {
    if (!sql.startsWith("INSERT INTO channel_thread_shares")) return env.DB.prepare(sql);
    return { bind(...values) { return { async run() {
      await setThreadSharePolicy(env.DB, ORG, "6601", false, 1);
      return env.DB.prepare(sql).bind(...values).run();
    } }; } };
  } };
  const result = await storeThreadShare(racing, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest });
  expect(result.status).toBe(409);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_thread_shares WHERE org_id=?").bind(ORG).first()).n).toBe(0);
});

test.each(["delete", "edit", "reply"])("sharing rejects a concurrent source %s before insertion", async (change) => {
  const { previewThreadShare, storeThreadShare, setThreadSharePolicy } = await import("../src/threadShares.js");
  const root = await say(toru, "Reviewed root");
  const reply = await say(toru, "Reviewed reply", root.id);
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const racing = { prepare(sql) {
    if (!sql.startsWith("INSERT INTO channel_thread_shares")) return env.DB.prepare(sql);
    return { bind(...values) { return { async run() {
      if (change === "delete") await env.DB.prepare("UPDATE channel_messages SET body='',deleted_at=? WHERE id=?").bind(new Date().toISOString(), reply.id).run();
      else if (change === "edit") await env.DB.prepare("UPDATE channel_messages SET body='Changed during publication' WHERE id=?").bind(reply.id).run();
      else await say(toru, "New reply during publication", root.id);
      return env.DB.prepare(sql).bind(...values).run();
    } }; } };
  } };
  const result = await storeThreadShare(racing, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest });
  expect(result.status).toBe(409);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_thread_shares WHERE org_id=?").bind(ORG).first()).n).toBe(0);
});

test("only admins change public sharing policy and stale saves do not revoke links", async () => {
  const policyUrl = `/channels/thread-sharing?orgId=${encodeURIComponent(ORG)}`;
  expect((await (await call(policyUrl, toru)).json()).policy).toEqual({ enabled: false, version: 0 });
  const save = (token, enabled, version) => call("/channels/thread-sharing", token, { method: "PUT", body: { orgId: ORG, enabled, version } });
  expect((await save(toru, true, 0)).status).toBe(403);
  await env.DB.prepare("UPDATE memberships SET role='owner' WHERE org_id=?1 AND user_github_id='6601'").bind(ORG).run();
  expect((await (await save(toru, true, 0)).json()).policy).toEqual({ enabled: true, version: 1 });
  const { previewThreadShare, storeThreadShare } = await import("../src/threadShares.js");
  const root = await say(toru, "Public review");
  const preview = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  const share = await storeThreadShare(env.DB, { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: preview.digest });
  expect((await save(toru, false, 0)).status).toBe(409);
  expect((await env.DB.prepare("SELECT revoked_at FROM channel_thread_shares WHERE id=?").bind(share.id).first()).revoked_at).toBeNull();
  expect((await save(toru, false, 1)).status).toBe(200);
  const revoked = await env.DB.prepare("SELECT revoked_at,snapshot FROM channel_thread_shares WHERE id=?").bind(share.id).first();
  expect(revoked.revoked_at).toBeTruthy();expect(revoked.snapshot).toBe("{}");
  expect((await save(toru, true, 2)).status).toBe(200);
  expect((await env.DB.prepare("SELECT revoked_at FROM channel_thread_shares WHERE id=?").bind(share.id).first()).revoked_at).toBe(revoked.revoked_at);
});

test("share storage binds the reviewed version and stores only a token hash", async () => {
  const { previewThreadShare, storeThreadShare, revokeOwnThreadShare, setThreadSharePolicy } = await import("../src/threadShares.js");
  const root = await say(toru, "Reviewed content");
  const reviewed = await previewThreadShare(env.DB, ORG, "b:cafe", root.id);
  const input = { orgId: ORG, channel: "b:cafe", threadId: root.id, userId: "6601", digest: reviewed.digest };
  expect((await storeThreadShare(env.DB, input)).status).toBe(403);
  await setThreadSharePolicy(env.DB, ORG, "6601", true, 0);
  const shared = await storeThreadShare(env.DB, input, Date.parse("2026-10-20T00:00:00Z"));
  expect(shared.token).toMatch(/^[a-f0-9]{64}$/);
  const saved = await env.DB.prepare("SELECT * FROM channel_thread_shares WHERE id=?").bind(shared.id).first();
  expect(saved.token_hash).not.toBe(shared.token);
  expect(JSON.parse(saved.snapshot)).toEqual(reviewed.snapshot);
  expect(saved.expires_at).toBe("2026-10-27T00:00:00.000Z");
  await say(mika, "Added after sharing", root.id);
  expect((await storeThreadShare(env.DB, input)).status).toBe(409);
  expect(JSON.parse((await env.DB.prepare("SELECT snapshot FROM channel_thread_shares WHERE id=?").bind(shared.id).first()).snapshot).messages).toHaveLength(1);
  expect((await revokeOwnThreadShare(env.DB, ORG, "6602", shared.id)).status).toBe(404);
  expect((await revokeOwnThreadShare(env.DB, "other", "6601", shared.id)).status).toBe(404);
  expect(await revokeOwnThreadShare(env.DB, ORG, "6601", shared.id)).toEqual({ revoked: true });
  expect(await revokeOwnThreadShare(env.DB, ORG, "6601", shared.id)).toEqual({ revoked: true });
  const revoked = await env.DB.prepare("SELECT snapshot,revoked_at FROM channel_thread_shares WHERE id=?").bind(shared.id).first();
  expect(revoked.revoked_at).toBeTruthy();expect(revoked.snapshot).toBe("{}");
});

test("share preview is authenticated, explicit data only, and reevaluates DLP", async () => {
  const root = await say(toru, "Internal proposal");
  await say(mika, "Confidential reply", root.id);
  await env.DB.prepare(`INSERT INTO message_files (id,org_id,channel,message_id,uploader,name,type,size,created_at)
    VALUES ('share_file',?1,'b:cafe',?2,'toru','secret-name.txt','text/plain',1,'2026-01-01')`).bind(ORG, root.id).run();
  const url = `/channels/thread/share-preview?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}`;
  const before = await (await call(url, toru)).json();
  expect(before.snapshot.messages).toHaveLength(2);
  expect(before.snapshot.messages[0]).toEqual({ author: "Toru", body: "Internal proposal", createdAt: root.createdAt, kind: "person", attachmentCount: 1 });
  expect(JSON.stringify(before.snapshot)).not.toContain("share_file");
  expect(JSON.stringify(before.snapshot)).not.toContain("secret-name.txt");
  expect(before.digest).toMatch(/^[a-f0-9]{64}$/);
  expect((await (await call(url, toru)).json()).digest).toBe(before.digest);
  await env.DB.prepare(`INSERT INTO dlp_rules (id,org_id,name,kind,pattern,action,created_by,created_at,updated_at)
    VALUES ('share_policy',?1,'Confidential','keywords','["Confidential"]','block','6601','2026-01-01','2026-01-01')`).bind(ORG).run();
  const blocked = await (await call(url, toru)).json();
  expect(blocked.blocked).toBe(true);
  expect(blocked.dlp).toEqual([{ id: "share_policy", name: "Confidential", action: "block" }]);
  await say(toru, "Later reply", root.id);
  expect((await (await call(url, toru)).json()).digest).not.toBe(before.digest);
  expect(before.snapshot.messages).toHaveLength(2);
  expect((await call(url.replace("channel=b:cafe", "channel=general"), toru)).status).toBe(404);
  expect((await call(url, "invalid-token")).status).not.toBe(200);
  const { previewThreadShare } = await import("../src/threadShares.js");
  const unavailablePolicy = { prepare(sql) {
    if (sql.startsWith("SELECT * FROM dlp_rules")) throw new Error("policy unavailable");
    return env.DB.prepare(sql);
  } };
  await expect(previewThreadShare(unavailablePolicy, ORG, "b:cafe", root.id)).rejects.toThrow("policy unavailable");
});

test("thread search includes the root, scopes replies and treats wildcards literally", async () => {
  const root = await say(toru, "Budget 100%_done");
  const match = await say(mika, "Confirmed 100%_done", root.id);
  await say(toru, "Confirmed 100XXdone", root.id);
  await say(toru, "Other thread 100%_done");
  const removed = await say(toru, "Deleted 100%_done", root.id);
  await env.DB.prepare("UPDATE channel_messages SET deleted_at='2026-01-01' WHERE id=?1").bind(removed.id).run();
  const url = `/channels/thread/search?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}&q=${encodeURIComponent("100%_done")}`;
  const found = await (await call(url, toru)).json();
  expect(found.messages.map(m => m.id)).toEqual([match.id, root.id]);
  expect(found.nextCursor).toBeNull();
  expect((await call(url.replace(root.id, match.id), toru)).status).toBe(404);
  expect((await call(`${url}&before=bad`, toru)).status).toBe(400);
  expect((await call(url.replace("channel=b:cafe", "channel=general"), toru)).status).toBe(404);
});

test("thread search pages all matches without repeating them", async () => {
  const root = await say(toru, "Needle root");
  for (let i = 0; i < 32; i++) await say(toru, `Needle ${i}`, root.id);
  const url = `/channels/thread/search?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}&q=Needle`;
  const first = await (await call(url, toru)).json();
  const last = await (await call(`${url}&before=${first.nextCursor}`, toru)).json();
  expect(first.messages).toHaveLength(30);
  expect(last.messages).toHaveLength(3);
  expect(last.nextCursor).toBeNull();
  expect(new Set([...first.messages, ...last.messages].map(m => m.id)).size).toBe(33);
// 33 real sends, one after another, each with its delivery: about 3 s on an
// idle machine (main as much as this branch), and past vitest's default 5 s
// on a busy CI runner. The time it is given matches the work it does.
}, 20_000);

test("references scan the whole thread in pages and enforce app visibility", async () => {
  const { referencedAppIds } = await import("../src/threadReferences.js");
  const link = id => `[App](#/apps/${id}/${encodeURIComponent(ORG)})`;
  expect(referencedAppIds(`${link("a")} ${link("a")} [Bad](https://example.com/#/apps/b/${encodeURIComponent(ORG)}) [Other](#/apps/c/other) [Bad](#/apps/%ZZ/x)`, ORG)).toEqual(["a"]);
  for (const id of ["visible", "private"]) {
    await env.DB.prepare(`INSERT INTO hx_apps (id,org_id,name,table_id,definition,created_by,created_at,updated_at)
      VALUES (?1,?2,?1,'unused','{}','6602','2026-01-01','2026-01-01')`).bind(id, ORG).run();
  }
  await env.DB.prepare("INSERT INTO hx_app_access (org_id,app_id,visibility,version) VALUES (?1,'private','private',1)").bind(ORG).run();
  const root = await say(toru, "Root");
  for (let i = 0; i < 21; i++) await say(toru, i === 20 ? `${link("visible")} ${link("private")}` : `Reply ${i}`, root.id);
  const url = `/channels/thread/references?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}`;
  const first = await (await call(url, toru)).json();
  expect(first.apps).toEqual([]);
  expect(first.nextCursor).toBeTruthy();
  const last = await (await call(`${url}&after=${first.nextCursor}`, toru)).json();
  expect(last.apps).toEqual([{ id: "visible", name: "visible" }]);
  expect(last.nextCursor).toBeNull();
  expect((await (await call(`${url}&after=${first.nextCursor}`, mika)).json()).apps.map(a => a.id)).toEqual(["visible", "private"]);
  expect((await call(`${url}&after=oops`, toru)).status).toBe(400);
  expect((await call(url.replace("channel=b:cafe", "channel=general"), toru)).status).toBe(404);
});

test("references exclude deleted messages, unsent files and files from another room", async () => {
  const root = await say(toru, "Root with attachments");
  const reply = await say(toru, "Deleted attachment", root.id);
  for (const [id, channel, messageId] of [
    ["ref_root", "b:cafe", root.id],
    ["ref_deleted", "b:cafe", reply.id],
    ["ref_other_room", "b:other", root.id],
    ["ref_unsent", "b:cafe", null],
  ]) {
    await env.DB.prepare(`INSERT INTO message_files (id,org_id,channel,message_id,uploader,name,type,size,created_at)
      VALUES (?1,?2,?3,?4,'toru','notes.txt','text/plain',1,'2026-01-01')`)
      .bind(id, ORG, channel, messageId).run();
  }
  await env.DB.prepare("UPDATE channel_messages SET deleted_at='2026-01-01' WHERE id=?1").bind(reply.id).run();
  const url = `/channels/thread/references?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}`;
  const result = await (await call(url, toru)).json();
  expect(result.files.map(file => file.id)).toEqual(["ref_root"]);
  expect(result.files[0]).toMatchObject({ name: "notes.txt", messageId: root.id });
  expect(result.files[0].url).toBeTruthy();
  expect((await call(url.replace(root.id, reply.id), toru)).status).toBe(404);
  await env.DB.prepare("UPDATE channel_messages SET deleted_at='2026-01-01' WHERE id=?1").bind(root.id).run();
  expect((await call(url, toru)).status).toBe(404);
});

test("search and references stay open on replies kept after their starter alone was deleted", async () => {
  const root = await say(toru, "Starter needle secret");
  const reply = await say(mika, "Reply needle", root.id);
  const removeOne = (token, messageId) => call("/channels/messages/single", token, { method: "DELETE", body: { orgId: ORG, channel: "b:cafe", messageId } });
  expect((await removeOne(toru, root.id)).status).toBe(200);
  const where = `orgId=${encodeURIComponent(ORG)}&channel=b:cafe&messageId=${root.id}`;
  const search = await call(`/channels/thread/search?${where}&q=needle`, kenji);
  expect(search.status).toBe(200);
  const found = await search.json();
  expect(found.messages.map(m => m.id)).toEqual([reply.id]);
  expect(JSON.stringify(found)).not.toContain("secret");
  expect((await call(`/channels/thread/references?${where}`, kenji)).status).toBe(200);
  // With the last reply gone, nothing is left to read there.
  expect((await removeOne(mika, reply.id)).status).toBe(200);
  expect((await call(`/channels/thread/search?${where}&q=needle`, kenji)).status).toBe(404);
  expect((await call(`/channels/thread/references?${where}`, kenji)).status).toBe(404);
});

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  for (const [id, login, name] of [["6601", "toru", "Toru"], ["6602", "mika", "Mika"], ["6603", "kenji", "Kenji"]]) {
    await upsertUser(env.DB, { githubId: id, login, name, avatarUrl: null, locale: "en" });
    await upsertMembership(env.DB, ORG, id, "member");
  }
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "6601" });
  toru = await createSession(env.DB, "6601", "gho_t");
  mika = await createSession(env.DB, "6602", "gho_m");
  kenji = await createSession(env.DB, "6603", "gho_k");
});

test("the threads you are in, newest reply first, and whether one is new", async () => {
  const beans = await say(toru, "New beans?");
  await pause();
  const hours = await say(mika, "Opening hours");
  await pause();
  await say(mika, "Ethiopian", beans.id);
  await pause();
  await say(kenji, "Nobody asked me", hours.id);
  await pause();
  // Toru started one; Mika is in both.
  expect((await threads(toru)).map((x) => x.parent.body)).toEqual(["New beans?"]);
  const forMika = await threads(mika);
  expect(forMika.map((x) => x.parent.body)).toEqual(["Opening hours", "New beans?"]);
  expect(forMika[0]).toMatchObject({ replyCount: 1, unread: true });
  expect(forMika[1].unread).toBe(false); // her own reply is the last word
  // Kenji is named in a reply: now he is in it.
  expect((await threads(kenji)).map((x) => x.parent.body)).toEqual(["Opening hours"]);
  await say(mika, "@Kenji roast date?", beans.id);
  expect((await threads(kenji)).map((x) => x.parent.body)).toEqual(["New beans?", "Opening hours"]);

  // Read on one device, read everywhere.
  const t0 = (await threads(toru))[0];
  expect(t0.unread).toBe(true);
  expect(t0.replies.map((r) => r.body)).toEqual(["Ethiopian", "@Kenji roast date?"]);
  await call("/channels/read", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe", thread: beans.id } });
  expect((await threads(toru))[0].unread).toBe(false);
  // And back to unread from a reply.
  const reply = t0.replies[0];
  const back = await call("/channels/unread", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe", messageId: reply.id } });
  expect((await back.json()).thread).toBe(beans.id);
  expect((await threads(toru))[0].unread).toBe(true);
});

test("mark unread moves a conversation's read position back", async () => {
  const a = await say(mika, "one");
  await pause();
  await say(mika, "two");
  await call("/channels/read", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe" } });
  const res = await call("/channels/unread", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe", messageId: a.id } });
  const { lastReadAt } = await res.json();
  expect(lastReadAt < a.createdAt).toBe(true);
  const list = await (await call(`/channels?orgId=${encodeURIComponent(ORG)}`, toru)).json();
  expect(list.reads["b:cafe"]).toBe(lastReadAt);
  expect((await call("/channels/unread", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe", messageId: "nope" } })).status).toBe(404);
});

// Activity and Threads are two views of the same replies: read in either,
// no longer new in the other.
test("a reply read in Activity is read in Threads, and a thread read clears its replies in Activity", async () => {
  const activity = async (token) => (await (await call(`/channels/activity?orgId=${encodeURIComponent(ORG)}`, token)).json()).items;
  const beans = await say(toru, "New beans?");
  await pause();
  const first = await say(mika, "Ethiopian", beans.id);
  await pause();
  expect((await threads(toru))[0].unread).toBe(true);
  const item = (await activity(toru)).find((i) => i.message.id === first.id);
  expect(item).toMatchObject({ type: "reply", unread: true });

  // Looked at in Activity: gone from Threads too, and said so for other devices.
  const seen = await (await call("/channels/read", toru, { method: "POST", body: { orgId: ORG, channel: "activity", items: [item.key] } })).json();
  expect(seen.threads).toEqual([{ thread: beans.id, lastReadAt: first.createdAt, readVersion: 1 }]);
  expect((await threads(toru))[0].unread).toBe(false);

  // A later reply is new in both, until read in either.
  await pause();
  const second = await say(kenji, "or Kenyan", beans.id);
  expect((await threads(toru))[0].unread).toBe(true);
  expect((await activity(toru)).find((i) => i.message.id === second.id).unread).toBe(true);
  await call("/channels/read", toru, { method: "POST", body: { orgId: ORG, channel: "b:cafe", thread: beans.id } });
  expect((await activity(toru)).find((i) => i.message.id === second.id).unread).toBe(false);
  expect((await threads(toru))[0].unread).toBe(false);

  // A reply in a conversation this person cannot read moves nothing.
  const { upsertBusiness } = await import("../src/db.js");
  await upsertBusiness(env.DB, ORG, { name: "Board", createdBy: "6602" });
  await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'board'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:board', 'mika', ?2)").bind(ORG, new Date().toISOString()).run().catch(() => {});
  const secret = await (await call("/channels/messages", mika, { method: "POST", body: { orgId: ORG, channel: "b:board", body: "secret" } })).json();
  const secretReply = await (await call("/channels/messages", mika, { method: "POST", body: { orgId: ORG, channel: "b:board", body: "reply", parentId: secret.message?.id } })).json();
  expect(secretReply.message?.parentId).toBe(secret.message.id);
  const other = await (await call("/channels/read", toru, { method: "POST", body: { orgId: ORG, channel: "activity", items: [`m:${secretReply.message.id}`] } })).json();
  expect(other.threads).toEqual([]);
});

test("Mark all as read, in Activity or in Threads, clears both; a thread read clears the mention that started it", async () => {
  const activity = async (token) => (await (await call(`/channels/activity?orgId=${encodeURIComponent(ORG)}`, token)).json()).items;
  const read = (token, body) => call("/channels/read", token, { method: "POST", body: { orgId: ORG, ...body } });

  // Activity's Mark all as read: the replies go from Threads too.
  const beans = await say(toru, "New beans?");
  await pause();
  await say(mika, "Ethiopian", beans.id);
  await pause();
  const named = await say(mika, "@Toru the grinder is back");
  expect((await activity(toru)).filter((i) => i.unread).length).toBe(2);
  expect((await threads(toru))[0].unread).toBe(true);
  const all = await (await read(toru, { channel: "activity" })).json();
  expect(all.items.length).toBe(2);
  expect(all.threads.map((t) => t.thread)).toEqual([beans.id]);
  expect((await activity(toru)).filter((i) => i.unread)).toEqual([]);
  expect((await threads(toru))[0].unread).toBe(false);
  expect(named.id).toBeTruthy();

  // Threads' Mark all as read: each thread read to its newest reply, and
  // Activity drops those replies.
  await pause();
  const later = await say(kenji, "or Kenyan", beans.id);
  expect((await threads(toru))[0].unread).toBe(true);
  const fromThreads = await (await read(toru, { channel: "threads" })).json();
  expect(fromThreads.threads).toEqual([{ thread: beans.id, lastReadAt: later.createdAt, readVersion: 2 }]);
  expect((await threads(toru))[0].unread).toBe(false);
  expect((await activity(toru)).find((i) => i.message.id === later.id).unread).toBe(false);

  // A thread whose first message named you: reading the thread reads it.
  await pause();
  const ask = await say(mika, "@Toru which roaster?");
  await pause();
  await say(mika, "the one on 5th", ask.id);
  expect((await activity(toru)).find((i) => i.message.id === ask.id).unread).toBe(true);
  await read(toru, { channel: "b:cafe", thread: ask.id });
  expect((await activity(toru)).find((i) => i.message.id === ask.id).unread).toBe(false);
});

async function seedBulkThreads(count) {
  const now = Date.now();
  const rootAt = new Date(now - 180_000).toISOString();
  const insert = env.DB.prepare(`INSERT INTO channel_messages
    (org_id, id, channel, author_login, kind, body, created_at, parent_id)
    VALUES (?1, ?2, 'b:cafe', ?3, 'message', 'bulk read fixture', ?4, ?5)`);
  const rows = Array.from({ length: count }, (_, i) => {
    const suffix = String(i).padStart(2, "0");
    return { thread: `bulk-root-${suffix}`, reply: `bulk-reply-${suffix}`, at: new Date(now - 120_000 + i * 1000).toISOString() };
  });
  await env.DB.batch(rows.flatMap(({ thread, reply, at }) => [
    insert.bind(ORG, thread, "toru", rootAt, null),
    insert.bind(ORG, reply, "mika", at, thread),
  ]));
  return rows;
}

function trackThreadReadBatches(writeBatch = statements => env.DB.batch(statements)) {
  const threadReads = new WeakSet();
  const sizes = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return new Proxy(statement, { get(target, method) {
        if (method === "bind") return (...values) => {
          if (values.length > 100) throw new Error("Simulated D1 bind limit exceeded");
          const bound = target.bind(...values);
          if (sql.includes("INSERT INTO channel_reads") && values[2].startsWith("t:")) threadReads.add(bound);
          return bound;
        };
        const value = target[method];
        return typeof value === "function" ? value.bind(target) : value;
      } });
    },
    batch(statements) {
      const count = statements.filter(statement => threadReads.has(statement)).length;
      if (!count) return env.DB.batch(statements);
      sizes.push(count);
      return writeBatch(statements);
    },
  };
  return { db, sizes };
}

const bulkRead = (body, db) => call("/channels/read", toru, { method: "POST", body: { orgId: ORG, ...body }, db });

test.each([["activity", 60], ["threads", 30]])("bulk %s returns %i ordered thread receipts from one batch", async (channel, count) => {
  const rows = await seedBulkThreads(count);
  const { db, sizes } = trackThreadReadBatches();
  const ordered = channel === "threads" ? [...rows].reverse() : rows;
  const response = await bulkRead({ channel }, db);
  expect(response.status).toBe(200);
  expect((await response.json()).threads).toEqual(ordered.map(({ thread, at }) => ({ thread, lastReadAt: at, readVersion: 1 })));
  expect(sizes).toEqual([count]);

  const { thread, reply, at } = rows[0];
  const empty = await bulkRead({ channel: "threads" }, db);
  expect((await empty.json()).threads).toEqual([]);
  const single = await bulkRead({ channel: "activity", items: [`m:${reply}`] }, db);
  expect((await single.json()).threads).toEqual([{ thread, lastReadAt: at, readVersion: 2 }]);
  expect(sizes).toEqual([count]);
});

test.each([100, 99])("100 Activity reply receipts update %i threads within the D1 bind limit", async (count) => {
  const rows = await seedBulkThreads(100);
  const { db, sizes } = trackThreadReadBatches();
  const [first, ...rest] = rows;
  const last = rest.pop();
  const updated = rows.slice(0, count);
  if (count === 99) {
    await env.DB.prepare("UPDATE channel_messages SET parent_id = ?1 WHERE org_id = ?2 AND id = ?3")
      .bind(first.thread, ORG, last.reply).run();
    updated[0] = { ...first, at: last.at };
  }
  const items = [first, ...rest.reverse(), last].map(({ reply }) => `m:${reply}`);
  const response = await bulkRead({ channel: "activity", items }, db);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items,
    threads: updated.map(({ thread, at }) => ({ thread, lastReadAt: at, readVersion: 1 })),
  });
  expect(sizes).toEqual([count]);
});

test("a failed thread receipt rolls back the Threads batch", async () => {
  const rows = await seedBulkThreads(3);
  const { sizes, db } = trackThreadReadBatches(statements => env.DB.batch([
    statements[0],
    env.DB.prepare("INSERT INTO channel_reads (org_id, login, channel, last_read_at) VALUES (?1, 'toru', 't:failure', NULL)").bind(ORG),
    ...statements.slice(1),
  ]));
  expect((await bulkRead({ channel: "threads" }, db)).status).toBe(500);
  expect(sizes).toEqual([3]);
  const { results } = await env.DB.prepare("SELECT channel FROM channel_reads WHERE org_id = ?1 AND login = 'toru'").bind(ORG).all();
  expect(results).toEqual([]);
  expect((await threads(toru)).filter(row => row.unread)).toHaveLength(rows.length);
});

test("retry after a dropped Activity batch response reports the committed versions", async () => {
  const rows = await seedBulkThreads(2);
  const [older, future] = rows;
  const ahead = new Date(Date.now() + 60_000).toISOString();
  const laterRead = new Date(Date.parse(older.at) + 1000).toISOString();
  await env.DB.prepare("UPDATE channel_messages SET created_at = ?1 WHERE org_id = ?2 AND id = ?3").bind(ahead, ORG, future.reply).run();
  await env.DB.prepare("INSERT INTO channel_reads (org_id, login, channel, last_read_at) VALUES (?1, 'toru', ?2, ?3)")
    .bind(ORG, `t:${older.thread}`, laterRead).run();
  const { sizes, db } = trackThreadReadBatches(async statements => {
    await env.DB.batch(statements);
    throw new Error("Lost thread receipt batch response");
  });
  const body = { channel: "activity", items: rows.map(row => `m:${row.reply}`).reverse() };
  expect((await bulkRead(body, db)).status).toBe(500);
  expect(sizes).toEqual([2]);
  const retry = await bulkRead(body);
  expect(retry.status).toBe(200);
  const { threads: receipts } = await retry.json();
  expect(receipts).toEqual([
    { thread: older.thread, lastReadAt: laterRead, readVersion: 2 },
    { thread: future.thread, lastReadAt: expect.any(String), readVersion: 2 },
  ]);
  expect(Date.parse(receipts[1].lastReadAt)).toBeLessThanOrEqual(Date.now());
});

// Named in somebody else's thread is being in it, in Activity as in Threads:
// the replies after the name come to Activity too, so seeing them there
// reads the thread — nobody has to open both.
test("named in a thread, its later replies are in Activity, and seeing them there reads it in Threads", async () => {
  const activity = async (token) => (await (await call(`/channels/activity?orgId=${encodeURIComponent(ORG)}`, token)).json()).items;
  const seenAll = async (token) => {
    const keys = (await activity(token)).filter((i) => i.unread).map((i) => i.key);
    return (await call("/channels/read", token, { method: "POST", body: { orgId: ORG, channel: "activity", items: keys } })).json();
  };

  // Named in a reply.
  const topic = await say(mika, "Mika's topic");
  await pause();
  await say(kenji, "before anyone named Toru", topic.id);
  await pause();
  await say(kenji, "@Toru what do you think", topic.id);
  await pause();
  await say(kenji, "and one more", topic.id);
  const items = (await activity(toru)).filter((i) => i.unread).map((i) => `${i.type}:${i.message.body}`);
  expect(items).toEqual(["reply:and one more", "mention:@Toru what do you think"]);
  expect((await threads(toru)).find((t) => t.parent.id === topic.id).unread).toBe(true);
  await seenAll(toru);
  expect((await threads(toru)).find((t) => t.parent.id === topic.id).unread).toBe(false);

  // Named in the first message.
  await pause();
  const ask = await say(mika, "@Toru look at this");
  await pause();
  await say(kenji, "reply under it", ask.id);
  expect((await activity(toru)).filter((i) => i.unread).map((i) => `${i.type}:${i.message.body}`)).toEqual(["reply:reply under it", "mention:@Toru look at this"]);
  await seenAll(toru);
  expect((await threads(toru)).find((t) => t.parent.id === ask.id).unread).toBe(false);

  // A thread nobody named you in stays out of your Activity.
  await pause();
  const other = await say(mika, "not for Toru");
  await say(kenji, "nor this", other.id);
  expect((await activity(toru)).some((i) => i.message.body === "nor this")).toBe(false);
});

const roomDirectory = async (token, params = {}) => call(`/channels/room-threads?${new URLSearchParams({ orgId: ORG, channel: 'b:cafe', ...params })}`, token);

test('room directory includes unanswered and non-participating roots, with exact tie pagination', async () => {
  const roots = [await say(mika, 'Unanswered'), await say(kenji, 'Another root'), await say(mika, 'Third root')];
  const at = '2026-01-01T00:00:00.000Z';
  for (const root of roots) await env.DB.prepare('UPDATE channel_messages SET created_at = ?1 WHERE id = ?2').bind(at, root.id).run();
  expect(await threads(toru)).toEqual([]);
  const first = await (await roomDirectory(toru, { limit: '2' })).json();
  expect(first.threads).toHaveLength(2);
  expect(first.threads.every(t => t.replyCount === 0 && t.unread && t.replies.length === 0)).toBe(true);
  const second = await (await roomDirectory(toru, { limit: '2', ...first.nextCursor })).json();
  expect(second.threads).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  expect([...first.threads, ...second.threads].map(t => t.parent.id).sort()).toEqual(roots.map(r => r.id).sort());
  expect((await roomDirectory(toru, { before: at })).status).toBe(400);
});

test('room directory orders by latest reply, reflects reads, and excludes deleted roots', async () => {
  const old = await say(mika, 'Older root'); await pause();
  const fresh = await say(kenji, 'Newer root'); await pause();
  const reply = await say(kenji, 'Latest reply', old.id);
  let page = await (await roomDirectory(toru)).json();
  expect(page.threads.map(t => t.parent.id)).toEqual([old.id, fresh.id]);
  expect(page.threads[0]).toMatchObject({ replyCount: 1, unread: true, replies: [{ id: reply.id }] });
  await call('/channels/read', toru, { method: 'POST', body: { orgId: ORG, channel: 'b:cafe', thread: old.id } });
  page = await (await roomDirectory(toru)).json();
  expect(page.threads[0].unread).toBe(false);
  await env.DB.prepare('UPDATE channel_messages SET deleted_at = ?1 WHERE id = ?2').bind(new Date().toISOString(), old.id).run();
  page = await (await roomDirectory(toru)).json();
  expect(page.threads.map(t => t.parent.id)).toEqual([fresh.id]);
});

test('room directory requires room membership and never accepts another workspace', async () => {
  const { upsertBusiness } = await import('../src/db.js');
  await upsertBusiness(env.DB, ORG, { name: 'Board', createdBy: '6602' });
  await env.DB.prepare("UPDATE businesses SET private = 1 WHERE org_id = ?1 AND slug = 'board'").bind(ORG).run();
  await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:board', 'mika', ?2)").bind(ORG, new Date().toISOString()).run().catch(() => {});
  expect((await roomDirectory(toru, { channel: 'b:board' })).status).toBe(404);
  expect((await roomDirectory(mika, { channel: 'b:board' })).status).toBe(200);
  expect((await roomDirectory(toru, { orgId: 'personal:another' })).status).not.toBe(200);
});

const renameThread = (token, messageId, title, version, extra = {}) => call('/channels/thread/title', token, { method: 'PUT', body: { orgId: ORG, channel: 'b:cafe', messageId, title, version, ...extra } });
test('thread titles persist separately, appear in the directory, and reject stale versions', async () => {
  const root = await say(toru, 'Original request stays intact');
  const response = await renameThread(toru, root.id, '採用面談', 0);
  expect(response.status).toBe(200);
  expect((await response.json()).parent).toMatchObject({ id: root.id, body: root.body, threadTitle: '採用面談', threadTitleVersion: 1, canRenameThread: true });
  const directory = await (await roomDirectory(mika)).json();
  expect(directory.threads[0].parent.threadTitle).toBe('採用面談');
  const read = await (await call(`/channels/thread?${new URLSearchParams({ orgId: ORG, channel: 'b:cafe', messageId: root.id })}`, mika)).json();
  expect(read.parent).toMatchObject({ threadTitle: '採用面談', threadTitleVersion: 1, canRenameThread: true });
  expect((await renameThread(mika, root.id, 'Newer title', 1)).status).toBe(200);
  expect((await renameThread(toru, root.id, 'Stale overwrite', 1)).status).toBe(409);
  expect((await env.DB.prepare('SELECT body FROM channel_messages WHERE id = ?1').bind(root.id).first()).body).toBe(root.body);
  expect((await env.DB.prepare('SELECT title,version FROM channel_thread_details WHERE message_id = ?1').bind(root.id).first())).toMatchObject({ title: 'Newer title', version: 2 });
});

test('thread rename rejects replies, deleted roots, guests, wrong rooms and malformed input', async () => {
  const root = await say(toru, 'Root'), reply = await say(mika, 'Reply', root.id);
  expect((await renameThread(toru, reply.id, 'Reply title', 0)).status).toBe(404);
  expect((await renameThread(toru, root.id, '', 0)).status).toBe(400);
  expect((await renameThread(toru, root.id, 'x'.repeat(161), 0)).status).toBe(400);
  expect((await renameThread(toru, root.id, 'Line\nbreak', 0)).status).toBe(400);
  expect((await renameThread(toru, root.id, 'Title', -1)).status).toBe(400);
  expect((await renameThread(toru, root.id, 'Title', 0, { orgId:'personal:elsewhere' })).status).not.toBe(200);
  const { upsertBusiness, upsertMembership } = await import('../src/db.js');
  await upsertBusiness(env.DB, ORG, { name:'Other', createdBy:'6601' });
  expect((await renameThread(toru, root.id, 'Title', 0, { channel:'b:other' })).status).toBe(404);
  await upsertMembership(env.DB, ORG, '6603', 'guest');
  await env.DB.prepare("INSERT OR IGNORE INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, 'b:cafe', 'kenji', ?2)").bind(ORG,new Date().toISOString()).run();
  expect((await renameThread(kenji, root.id, 'Guest title', 0)).status).toBe(403);
  await env.DB.prepare('UPDATE channel_messages SET deleted_at = ?1 WHERE id = ?2').bind(new Date().toISOString(),root.id).run();
  expect((await renameThread(toru, root.id, 'Deleted title', 0)).status).toBe(404);
});

test('unsending a root removes its saved name with the original message', async () => {
  const root = await say(toru, 'Disposable local test root');
  expect((await renameThread(toru, root.id, 'Private thread name', 0)).status).toBe(200);
  const response = await call('/channels/messages', toru, { method:'DELETE', body:{orgId:ORG,channel:'b:cafe',messageId:root.id} });
  expect(response.status).toBe(200);
  expect(await env.DB.prepare('SELECT title FROM channel_thread_details WHERE message_id = ?1').bind(root.id).first()).toBeNull();
  expect((await renameThread(toru, root.id, 'Restore name', 0)).status).toBe(404);
});


test("home thread pins persist per user, are idempotent, and hide deleted roots", async () => {
  const root = await say(toru, "Pinned work");
  const reply = await say(mika, "Reply", root.id);
  const pin = (token, messageId, pinned) => call("/channels/thread-pins", token, {method:"PUT",body:{orgId:ORG,messageId,pinned}});
  expect((await pin(toru, reply.id, true)).status).toBe(404);
  expect((await pin(toru, root.id, "yes")).status).toBe(400);
  expect((await pin(toru, root.id, true)).status).toBe(200);
  expect((await (await pin(toru, root.id, true)).json()).pins).toHaveLength(1);
  const read = async token => (await (await call(`/channels/thread-pins?orgId=${encodeURIComponent(ORG)}`,token)).json()).pins;
  expect(await read(toru)).toMatchObject([{id:root.id,view:"b:cafe",title:"Pinned work"}]);
  expect(await read(mika)).toEqual([]);
  await env.DB.prepare("UPDATE channel_messages SET deleted_at=? WHERE id=?").bind(new Date().toISOString(),root.id).run();
  expect(await read(toru)).toEqual([]);
  expect((await pin(toru, root.id, true)).status).toBe(404);
  expect((await pin(toru, root.id, false)).status).toBe(200);
  expect(await env.DB.prepare("SELECT 1 FROM channel_thread_pins WHERE message_id=?").bind(root.id).first()).toBeNull();
});

test("thread pins recheck private-room access and workspace membership on every read", async () => {
  const root = await say(toru, "Confidential work");
  const pin = (token, orgId, pinned) => call("/channels/thread-pins", token, {method:"PUT",body:{orgId,messageId:root.id,pinned}});
  expect((await pin(mika, ORG, true)).status).toBe(200);
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=? AND slug='cafe'").bind(ORG).run();
  await env.DB.prepare("INSERT OR IGNORE INTO conversation_members (org_id,channel,login,added_at) VALUES (?,'b:cafe','toru',?)").bind(ORG,new Date().toISOString()).run();
  const result = await (await call(`/channels/thread-pins?orgId=${encodeURIComponent(ORG)}`,mika)).json();
  expect(result.pins).toEqual([]);
  expect((await pin(mika, ORG, true)).status).toBe(404);
  expect((await pin(mika, "personal:elsewhere", true)).status).not.toBe(200);
  expect((await pin(mika, ORG, false)).status).toBe(200);
  expect((await pin(toru, ORG, true)).status).toBe(200);
  await renameThread(toru,root.id,"Updated thread name",0);
  expect((await (await call(`/channels/thread-pins?orgId=${encodeURIComponent(ORG)}`,toru)).json()).pins[0].title).toBe("Updated thread name");
});


test("unsending a root removes every user's home pin atomically", async () => {
  const root = await say(toru, "Disposable pinned root");
  for (const token of [toru,mika]) expect((await call("/channels/thread-pins",token,{method:"PUT",body:{orgId:ORG,messageId:root.id,pinned:true}})).status).toBe(200);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_thread_pins WHERE message_id=?").bind(root.id).first()).n).toBe(2);
  expect((await call("/channels/messages",toru,{method:"DELETE",body:{orgId:ORG,channel:"b:cafe",messageId:root.id}})).status).toBe(200);
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM channel_thread_pins WHERE message_id=?").bind(root.id).first()).n).toBe(0);
});

const muteThread = (token, messageId, muted, extra = {}) => call('/channels/thread/notifications', token, { method: 'PUT', body: { orgId: ORG, channel: 'b:cafe', messageId, muted, ...extra } });
test('thread mute is personal, persists for another session, and does not mute the room', async () => {
  const root = await say(toru, 'Root'), reply = await say(mika, 'Reply', root.id);
  expect((await muteThread(toru, root.id, true)).status).toBe(200);
  const url = `/channels/thread/notifications?${new URLSearchParams({orgId:ORG,channel:'b:cafe',messageId:root.id})}`;
  const { createSession } = await import('../src/db.js');
  const otherSession = await createSession(env.DB, '6601', 'other-session');
  expect(await (await call(url, otherSession)).json()).toEqual({muted:true,left:false});
  expect(await (await call(url, mika)).json()).toEqual({muted:false,left:false});
  expect(await env.DB.prepare('SELECT 1 FROM channel_prefs WHERE org_id=?1').bind(ORG).first()).toBeNull();
  expect((await muteThread(toru, reply.id, true)).status).toBe(404);
  expect((await muteThread(toru, root.id, 'true')).status).toBe(400);
  expect((await muteThread(toru, root.id, true, {orgId:'personal:elsewhere'})).status).not.toBe(200);
  expect(await (await muteThread(toru, root.id, false)).json()).toEqual({muted:false,left:false});
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(ORG).run();
  expect((await call(url, mika)).status).not.toBe(200);
  expect((await muteThread(mika, root.id, true)).status).not.toBe(200);
});

test('leaving a thread is personal across sessions, hides its updates, and keeps read/reply access', async () => {
  const root = await say(toru, 'Root'), firstReply = await say(mika, 'First reply', root.id);
  const url = `/channels/thread/notifications?${new URLSearchParams({orgId:ORG,channel:'b:cafe',messageId:root.id})}`;
  const { createSession } = await import('../src/db.js');
  const otherSession = await createSession(env.DB, '6601', 'toru-second-device');

  expect((await (await call('/channels/thread/notifications', toru, {method:'PUT',body:{orgId:ORG,channel:'b:cafe',messageId:root.id,left:true}})).json()).left).toBe(true);
  expect(await (await call(url, otherSession)).json()).toMatchObject({muted:false,left:true});
  await say(mika, 'A later reply', root.id);
  expect((await threads(toru)).some(thread => thread.parent.id === root.id)).toBe(false);
  expect((await threads(mika)).some(thread => thread.parent.id === root.id)).toBe(true);
  const accessible = await call(`/channels/thread?${new URLSearchParams({orgId:ORG,channel:'b:cafe',messageId:root.id})}`, otherSession);
  expect(accessible.status).toBe(200);
  expect((await accessible.json()).replies.map(reply => reply.id)).toContain(firstReply.id);

  await say(otherSession, 'Reply while left', root.id);
  expect((await (await call(url, otherSession)).json()).left).toBe(true);
  expect((await threads(toru)).some(thread => thread.parent.id === root.id)).toBe(false);

  await call('/channels/thread/notifications', otherSession, {method:'PUT',body:{orgId:ORG,channel:'b:cafe',messageId:root.id,left:false}});
  expect((await threads(toru)).some(thread => thread.parent.id === root.id)).toBe(true);
});

test('leaving a thread also removes its replies and mentions from Activity without revoking access', async () => {
  const root = await say(mika, 'Root for Activity');
  const mention = await say(toru, '@Mika please review this thread', root.id);
  await env.DB.prepare("INSERT INTO channel_thread_leaves(org_id,login,message_id) VALUES (?1,'toru',?2)").bind(ORG, root.id).run();
  const activity = await (await call(`/channels/activity?${new URLSearchParams({orgId:ORG})}`, toru)).json();
  expect(activity.items.some(item => item.message.id === mention.id)).toBe(false);
  expect((await threads(toru)).some(thread => thread.parent.id === root.id)).toBe(false);
  const accessible = await call(`/channels/thread?${new URLSearchParams({orgId:ORG,channel:'b:cafe',messageId:root.id})}`, toru);
  expect(accessible.status).toBe(200);
});


test("room search excludes other rooms, deleted messages and thread-only replies, with literal matching", async () => {
  const root = await say(toru, "Room 100%_done");
  await say(mika, "Thread only 100%_done", root.id);
  const broadcast = await say(mika, "Also visible 100%_done", root.id);
  await env.DB.prepare("UPDATE channel_messages SET also_channel=1 WHERE id=?1").bind(broadcast.id).run();
  const deleted = await say(toru, "Deleted 100%_done");
  await env.DB.prepare("UPDATE channel_messages SET deleted_at='2026-01-01' WHERE id=?1").bind(deleted.id).run();
  await say(toru, "Not literal 100XXdone");
  await call("/channels/messages",toru,{method:"POST",body:{orgId:ORG,channel:"general",body:"Elsewhere 100%_done"}});
  const url = `/channels/room/search?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&q=${encodeURIComponent("100%_done")}`;
  const found=await (await call(url,toru)).json();
  expect(found.messages.map(m=>m.id)).toEqual([broadcast.id,root.id]);
  expect((await call(url+"&before=invalid",toru)).status).toBe(400);
  expect((await call(url.replace("q=100%25_done","q="),toru)).status).toBe(400);
  expect((await call(url,"invalid")).status).not.toBe(200);
  await env.DB.prepare("UPDATE businesses SET private=1 WHERE org_id=?1 AND slug='cafe'").bind(ORG).run();
  expect((await call(url,kenji)).status).toBe(404);
});

test("room search pages every match without repeats or timestamp ties dropping messages",async()=>{
  for(let i=0;i<33;i++)await say(toru,`Room needle ${i}`);
  const url=`/channels/room/search?orgId=${encodeURIComponent(ORG)}&channel=b:cafe&q=needle`;
  const first=await(await call(url,toru)).json();
  const last=await(await call(url+`&before=${first.nextCursor}`,toru)).json();
  expect(first.messages).toHaveLength(30);expect(last.messages).toHaveLength(3);expect(last.nextCursor).toBeNull();
  expect(new Set([...first.messages,...last.messages].map(m=>m.id)).size).toBe(33);
});
