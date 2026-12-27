import { env } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import worker from "../src/index.js";
import { createSession, upsertMembership, upsertUser } from "../src/db.js";

const orgId = "personal:room-list";
const at = "2026-01-02T00:00:00.000Z";
let tokens;

const get = (path, token, view) => {
  const url = new URL(path, "https://example.com");
  url.search = new URLSearchParams({ orgId, ...(view ? { view } : {}) });
  return worker.fetch(new Request(url, { headers: { "x-session-token": token } }), env, { waitUntil() {} });
};
const json = async (...args) => {
  const response = await get(...args);
  expect(response.status).toBe(200);
  return response.json();
};

beforeEach(async () => {
  tokens = {};
  for (const [login, role] of [["viewer", "member"], ["guest", "guest"], ["other", "member"], ["outsider", null]]) {
    await upsertUser(env.DB, { githubId: login, login, name: login, locale: "en" });
    if (role) await upsertMembership(env.DB, orgId, login, role);
    tokens[login] = await createSession(env.DB, login, "email-auth");
  }
  const room = env.DB.prepare("INSERT INTO businesses(org_id,slug,name,created_at,private,archived_at) VALUES(?,?,?,?,?,?)");
  const member = env.DB.prepare("INSERT INTO conversation_members(org_id,channel,login,added_at) VALUES(?,?,?,?)");
  const message = env.DB.prepare("INSERT INTO channel_messages(id,org_id,channel,author_login,kind,body,created_at) VALUES(?,?,?,?,'message','fixture',?)");
  await env.DB.batch([
    room.bind(orgId, "public", "Public", at, 0, null),
    room.bind(orgId, "private", "Private", at, 1, null),
    room.bind(orgId, "hidden", "Hidden", at, 1, null),
    room.bind(orgId, "archived", "Archived", at, 0, at),
    member.bind(orgId, "b:private", "viewer", at),
    member.bind(orgId, "b:private", "guest", at),
    member.bind(orgId, "b:hidden", "other", at),
    message.bind("m1", orgId, "b:public", "viewer", at),
    message.bind("m2", orgId, "b:public", "other", at),
    message.bind("m3", orgId, "b:private", "other", at),
    message.bind("m4", orgId, "b:hidden", "other", at),
    message.bind("m5", orgId, "b:deleted", "other", at),
    message.bind("m6", orgId, "dm:other|viewer", "other", at),
    env.DB.prepare("INSERT INTO hx_room_access(org_id,channel,version,deleted_at) VALUES(?, 'b:deleted',1,?)").bind(orgId, at),
    env.DB.prepare("INSERT INTO channel_reads(org_id,login,channel,last_read_at) VALUES(?, 'viewer','b:private',?)").bind(orgId, at),
  ]);
});

test("compact Room rows retain visibility and order without private member keys", async () => {
  const full = await json("/businesses", tokens.viewer);
  expect(full.businesses.find(({ slug }) => slug === "private").memberKeys).toHaveLength(2);
  expect(await json("/businesses", tokens.viewer, "unknown")).toEqual(full);
  expect(await json("/businesses", tokens.viewer, "room-list")).toEqual({
    businesses: full.businesses.map(({ slug, name, private: isPrivate }) => (
      isPrivate ? { slug, name, private: true } : { slug, name }
    )),
  });
  expect(await json("/businesses", tokens.guest, "room-list")).toEqual({
    businesses: [{ slug: "private", name: "Private", private: true }],
  });
  expect((await get("/businesses", tokens.outsider, "room-list")).status).toBe(403);
});

test("Room badges match the full directory with timestamp ties, reads, and Room access", async () => {
  for (const token of [tokens.viewer, tokens.guest]) {
    const full = await json("/channels", token);
    const badges = await json("/channels", token, "room-read-state");
    expect(badges).toEqual({
      roomUnread: Object.fromEntries(full.activity.filter(item => item.channel.startsWith("b:")).map(item => [
        item.channel, item.lastBy !== "me" && item.lastAt > (full.reads[item.channel] || ""),
      ])),
    });
    expect(badges.roomUnread).not.toHaveProperty("b:deleted");
    expect(badges.roomUnread).not.toHaveProperty("b:hidden");
    expect(badges.roomUnread["b:private"]).toBe(token === tokens.guest);
    expect(Object.hasOwn(badges.roomUnread, "b:public")).toBe(token === tokens.viewer);
  }
  expect((await get("/channels", tokens.outsider, "room-read-state")).status).toBe(403);
});
