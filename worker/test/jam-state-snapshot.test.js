import { env, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { createSession, upsertMembership, upsertUser } from "../src/db.js";
import { jamStatesFor } from "../src/jam.js";
import { joined, message } from "./helpers.js";

const org = "jam-snapshot-test";
const startedAt = "2026-01-01T00:00:00.000Z";
const later = "2026-01-01T00:00:01.000Z";
const storeKey = (channel) => `jam:${org}:${channel}`;

function socket(key, { peerId = key, since = startedAt, pending = false, readyState = 1, orgId = org } = {}) {
  const att = { orgId, userId: "peer", jam: { key, peerId, since, pending, mode: "off" } };
  return { readyState, deserializeAttachment: () => structuredClone(att) };
}

test("a WebSocket reconnect receives the current state of both active Jams", async () => {
  const connected = [];
  for (const [githubId, login] of [["4201", "viewer"], ["4202", "peer"], ["4203", "other"]]) {
    await upsertUser(env.DB, { githubId, login, name: login });
    await upsertMembership(env.DB, org, githubId, "member");
    connected.push(await createSession(env.DB, githubId, `session-${login}`));
  }

  const [viewer, ...peers] = connected;
  const channels = ["b:z", "b:a"];
  for (const [index, channel] of channels.entries()) {
    const peer = await joined(org, peers[index]);
    peer.ws.send(JSON.stringify({ type: "jam_join", payload: { channel, mode: "off" } }));
    expect(await message(peer.messages, (event) => event.name === "jam_joined")).toBeTruthy();
  }
  const reconnect = await joined(org, viewer);
  for (const channel of channels) {
    const event = await message(reconnect.messages, (event) => event.name === "jam_state" && event.value.channel === channel);
    expect(event?.value).toMatchObject({ active: true, participants: [expect.objectContaining({ peerId: expect.any(String) })] });
  }
});

test("reconnect batches only visible Jam keys and preserves channel and peer order", async () => {
  for (const [githubId, login] of [["4201", "viewer"], ["4202", "peer"]]) {
    await upsertUser(env.DB, { githubId, login, name: login });
    await upsertMembership(env.DB, org, githubId, "member");
  }
  await env.DB.prepare("INSERT INTO businesses (org_id,slug,name,created_at,private) VALUES (?,'private','Private',?,1)")
    .bind(org, startedAt).run();
  await env.DB.prepare("INSERT INTO hx_room_access (org_id,channel,version,deleted_at) VALUES (?,'b:removed',1,?)")
    .bind(org, startedAt).run();
  await env.DB.prepare("INSERT INTO conversation_members (org_id,channel,login,added_at) VALUES (?,'g:joined','viewer',?)")
    .bind(org, startedAt).run();

  const channels = ["b:z", "g:joined", "dm:peer|viewer", "b:a"];
  const sockets = [
    socket("b:z", { peerId: "latest", since: later }),
    socket("b:private"), socket("b:removed"), socket("g:denied"), socket("dm:peer|stranger"),
    socket("g:joined", { pending: true }), socket("dm:peer|viewer"),
    socket("b:a", { readyState: 3 }), socket("b:other-org", { orgId: "other-org" }),
    socket("b:z", { peerId: "earliest" }), socket("b:z", { peerId: "same-time" }),
  ];
  const stub = env.ORG_RELAY.get(env.ORG_RELAY.idFromName(org));
  const { reads, events } = await runInDurableObject(stub, async (relay, state) => {
    await state.storage.put(storeKey("b:z"), { mode: "notes", startedAt, messageId: "z-thread" });
    await state.storage.put(storeKey("b:a"), { mode: "full", startedAt, messageId: "closed-thread" });
    const reads = [];
    const storage = { get(keys) { reads.push(keys); return state.storage.get(keys); } };
    const events = await jamStatesFor({ db: relay.db, state: { storage, getWebSockets: () => sockets } }, org, "viewer", "4201");
    return { reads, events };
  });
  expect(reads).toEqual([channels.map(storeKey)]);
  expect(events.map(({ value }) => value.channel)).toEqual(["b:z", "g:joined", expect.stringMatching(/^dm:/), "b:a"]);
  expect(events[0].value).toMatchObject({ active: true, mode: "notes", startedAt, messageId: "z-thread", recorderPeerId: "earliest" });
  expect(events[0].value.participants.map(({ peerId }) => peerId)).toEqual(["earliest", "same-time", "latest"]);
  expect(events[1].value).toMatchObject({ active: false, participants: [] });
  expect(events[2].value).toMatchObject({ active: true, mode: "off", startedAt, messageId: null });
  expect(events[3].value).toMatchObject({ active: false, mode: "full", startedAt: null, messageId: null, participants: [] });
});

test("reconnect pairs each batch with current peers before reading the next", async () => {
  const channels = Array.from({ length: 9 }, (_, i) => `b:room-${i}`);
  const [first] = channels;
  const last = channels.at(-1);
  let sockets = channels.map((channel) => socket(channel));
  const reads = [];
  const storage = {
    async get(keys) {
      reads.push(keys);
      // Model two rooms restarting between batches. Each result should pair
      // the metadata from its own read with the peers present at that time.
      await Promise.resolve();
      if (reads.length === 2) {
        sockets = sockets.slice(1, -1).concat([
          socket(first, { peerId: "first-new", since: later }),
          socket(last, { peerId: "last-new", since: later }),
        ]);
        return new Map([[storeKey(last), { mode: "full", startedAt: later, messageId: "last-new-thread" }]]);
      }
      return new Map([[storeKey(first), { mode: "notes", startedAt, messageId: "first-old-thread" }]]);
    },
  };
  const relay = { db: env.DB, state: { storage, getWebSockets: () => sockets } };
  const events = await jamStatesFor(relay, org, "viewer", "4201");
  expect(reads).toEqual([channels.slice(0, 8).map(storeKey), [storeKey(last)]]);
  expect(events[0].value).toMatchObject({ startedAt, messageId: "first-old-thread", recorderPeerId: first });
  expect(events.at(-1).value).toMatchObject({ startedAt: later, messageId: "last-new-thread", recorderPeerId: "last-new" });
});

test("a dropped storage read rejects the reconnect snapshot", async () => {
  const sockets = Array.from({ length: 9 }, (_, i) => socket(`b:room-${i}`));
  const dropped = new Error("fixture storage read dropped");
  let reads = 0;
  const storage = {
    async get() {
      if (++reads === 2) throw dropped;
      return new Map();
    },
  };
  const relay = { db: env.DB, state: { storage, getWebSockets: () => sockets } };
  await expect(jamStatesFor(relay, org, "viewer", "4201")).rejects.toBe(dropped);
  expect(reads).toBe(2);
});
