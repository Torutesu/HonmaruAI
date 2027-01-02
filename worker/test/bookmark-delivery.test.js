import { env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { createSession, upsertMembership, upsertUser } from "../src/db.js";

vi.mock("../src/bookmarks.js", async (original) => {
  const bookmarks = await original();
  return { ...bookmarks, toClientBookmark: vi.fn(bookmarks.toClientBookmark) };
});

// The runtime preloads the Worker before this test registers its mock.
vi.resetModules();
const { default: worker } = await import("../src/index.js");
const { toClientBookmark } = await import("../src/bookmarks.js");

const orgId = "bookmark-fixture";
const channel = "b:links";
const createdAt = "2026-09-01T00:00:00.000Z";
const url = "https://example.invalid/";

async function fixture(isPrivate) {
  await env.DB.prepare("INSERT INTO orgs (id, name, created_at) VALUES (?1, 'Fixture', ?2)").bind(orgId, createdAt).run();
  for (const [githubId, login, name, role] of [
    ["1", "editor", "Editor", "admin"],
    ["2", "reader", "Reader", isPrivate ? "guest" : "member"],
    ["3", "outsider", "Outsider", "member"],
  ]) {
    await upsertUser(env.DB, { githubId, login, name });
    await upsertMembership(env.DB, orgId, githubId, role);
  }
  await env.DB.prepare("INSERT INTO businesses (org_id, slug, name, private, created_at) VALUES (?1, 'links', 'Links', ?2, ?3)")
    .bind(orgId, Number(isPrivate), createdAt).run();
  if (isPrivate) {
    await env.DB.prepare("INSERT INTO conversation_members (org_id, channel, login, added_at) VALUES (?1, ?2, 'editor', ?3), (?1, ?2, 'reader', ?3)")
      .bind(orgId, channel, createdAt).run();
  }
  await env.DB.batch([
    ["later", "editor", 4],
    ["legacy", null, 1],
    ["guest-link", "reader", 2],
    ["departed", "former-member", 3],
    ["first", "editor", 0],
  ].map(([id, author, position]) => env.DB.prepare(
    "INSERT INTO channel_bookmarks (id, org_id, channel, title, url, created_by, created_at, position) VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7)"
  ).bind(id, orgId, channel, url, author, createdAt, position)));

  const tokens = await Promise.all(["1", "2", "3"].map((id) => createSession(env.DB, id, "test")));
  const announcements = [];
  const relayFetch = vi.fn(async (_url, init) => {
    announcements.push(JSON.parse(init.body));
    return new Response("{}");
  });
  const ORG_RELAY = { idFromName: (name) => name, get: () => ({ fetch: relayFetch }) };
  async function call(viewer = 0, method = "PUT", changes = { id: "first", title: "Edited" }) {
    const jobs = [];
    const query = new URLSearchParams({ orgId, channel });
    const response = await worker.fetch(new Request(`https://example.invalid/channels/bookmarks?${query}`, {
      method,
      headers: { "content-type": "application/json", "x-session-token": tokens[viewer] },
      ...(method === "GET" ? {} : { body: JSON.stringify({ orgId, channel, ...changes }) }),
    }), { ...env, ORG_RELAY }, { waitUntil: (job) => jobs.push(job) });
    await Promise.all(jobs);
    return response;
  }
  return { call, announcements, relayFetch };
}

function expectedBookmarks(owned) {
  return [
    ["first", "Edited", "Editor"],
    ["legacy", "legacy", null],
    ["guest-link", "guest-link", "Reader"],
    ["departed", "departed", null],
    ["later", "later", "Editor"],
  ].map(([id, title, addedBy]) => ({ id, title, url, addedBy, mine: owned.includes(id), createdAt }));
}

test("a private bookmark edit formats each bookmark once for the response and all authorized viewers", async () => {
  const { call, announcements } = await fixture(true);
  vi.mocked(toClientBookmark).mockClear();

  const response = await call();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ bookmarks: expectedBookmarks(["first", "later"]) });
  expect(announcements).toHaveLength(1);
  expect(announcements[0].deliveries.map(({ to, event }) => [to, event.name, event.value])).toEqual([
    ["editor", "channel_bookmarks", { channel, bookmarks: expectedBookmarks(["first", "later"]) }],
    ["reader", "channel_bookmarks", { channel, bookmarks: expectedBookmarks(["guest-link"]) }],
  ]);
  expect(toClientBookmark).toHaveBeenCalledTimes(5);

  await env.DB.prepare("DELETE FROM conversation_members WHERE org_id = ?1 AND channel = ?2 AND login = 'reader'")
    .bind(orgId, channel).run();
  expect((await call(1)).status).toBe(404);
  expect((await call(2)).status).toBe(404);
  expect(announcements).toHaveLength(1);
  expect((await call()).status).toBe(200);
  expect(announcements[1].deliveries.map(({ to }) => to)).toEqual(["editor"]);
});

test("public bookmark delivery retains legacy ownership and a relay failure leaves the edit stored", async () => {
  const { call, announcements, relayFetch } = await fixture(false);
  expect((await call()).status).toBe(200);
  expect(announcements).toEqual([{ events: [expect.objectContaining({
    name: "channel_bookmarks",
    value: { channel, bookmarks: expectedBookmarks(["legacy"]) },
  })] }]);

  relayFetch.mockRejectedValueOnce(new Error("relay unavailable"));
  const response = await call(0, "PUT", { id: "first", title: "Saved" });
  expect(response.status).toBe(200);
  const saved = await response.json();
  expect(saved.bookmarks[0]).toMatchObject({ title: "Saved", mine: true });
  expect(await (await call(0, "GET")).json()).toEqual(saved);
});
