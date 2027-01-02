import { env } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vitest";
import { createSession, upsertBusiness, upsertMembership, upsertUser } from "../src/db.js";
import { createManagedRoom } from "../src/harness/roomCreation.js";
import { memberRef } from "../src/team.js";

const fixture = vi.hoisted(() => ({ extraMembers: [], refReads: 0 }));
vi.mock("../src/team.js", async (original) => {
  const team = await original();
  return {
    ...team,
    async listMembers(...args) {
      const members = await team.listMembers(...args);
      return [...members, ...fixture.extraMembers].map(({ ref, ...member }) => ({
        ...member,
        get ref() {
          fixture.refReads++;
          return ref;
        },
      }));
    },
  };
});

vi.resetModules();
const { default: worker } = await import("../src/index.js");
const orgId = "managed-details-fixture";

beforeEach(async () => {
  fixture.extraMembers = [];
  fixture.refReads = 0;
  for (const id of ["owner", "reader", "uninvited"]) {
    await upsertUser(env.DB, { githubId: id, login: id, name: id, locale: "en" });
    await upsertMembership(env.DB, orgId, id, "member");
  }
});

async function room(privateRoom) {
  const result = await createManagedRoom(env.DB, orgId, "owner", {
    requestId: "managed-details-request",
    name: "Planning",
    private: privateRoom,
    color: "teal",
    guidelines: "",
    memberRefs: [await memberRef(orgId, "reader")],
    agentIds: [],
  });
  expect(result.created, result.error).toBe(true);
  return result.room.channel;
}

async function details(channel, id) {
  const token = await createSession(env.DB, id, "test");
  const url = "https://example.test/channels/details?" + new URLSearchParams({ orgId, channel });
  const pending = [];
  const response = await worker.fetch(
    new Request(url, { headers: { "x-session-token": token } }),
    env,
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);
  return response;
}

function peopleOf(body) {
  return body.members.people.map(({ name, roomRole, canChangeRole, canRemove }) => ({
    name, roomRole, canChangeRole, canRemove,
  }));
}

test("private managed room details show only its roster and protect the sole admin", async () => {
  const channel = await room(true);
  const owner = await details(channel, "owner");
  expect(owner.status).toBe(200);
  const body = await owner.json();
  expect(body.channel).toMatchObject({ private: true, managed: true, canInvite: true });
  expect(body.counts.members).toBe(2);
  expect(peopleOf(body)).toEqual([
    { name: "owner", roomRole: "admin", canChangeRole: false, canRemove: false },
    { name: "reader", roomRole: "member", canChangeRole: true, canRemove: true },
  ]);

  const reader = await details(channel, "reader");
  expect(reader.status).toBe(200);
  expect(peopleOf(await reader.json())).toEqual([
    { name: "owner", roomRole: "admin", canChangeRole: false, canRemove: false },
    { name: "reader", roomRole: "member", canChangeRole: false, canRemove: false },
  ]);
  expect((await details(channel, "uninvited")).status).toBe(404);
});

test("unmanaged room details keep the workspace roster without reading refs twice", async () => {
  await upsertBusiness(env.DB, orgId, { name: "Legacy", createdBy: "owner" });
  const response = await details("b:legacy", "owner");
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.channel).not.toHaveProperty("managed");
  expect(body.members.people.map((person) => person.name)).toEqual(["owner", "reader", "uninvited"]);
  expect(body.members.people.every((person) => !("roomRole" in person))).toBe(true);
  expect(fixture.refReads).toBe(3);
});

test("managed room details keep first-match roles for duplicate refs", async () => {
  const channel = await room(false);
  fixture.extraMembers = [
    { name: "Duplicate admin ref", login: "reader", ref: await memberRef(orgId, "owner") },
    { name: "Duplicate uninvited ref", login: "reader", ref: await memberRef(orgId, "uninvited") },
  ];
  const response = await details(channel, "owner");
  expect(response.status).toBe(200);
  expect(peopleOf(await response.json())).toEqual([
    { name: "owner", roomRole: "admin", canChangeRole: false, canRemove: false },
    { name: "reader", roomRole: "member", canChangeRole: true, canRemove: true },
    { name: "Duplicate admin ref", roomRole: "admin", canChangeRole: false, canRemove: false },
  ]);
});

test("managed room details read member refs a linear number of times", async () => {
  const channel = await room(false);
  fixture.extraMembers = Array.from({ length: 5000 }, (_, index) => ({
    login: `fixture-${index}`,
    ref: `ref-${index}`,
  }));
  const response = await details(channel, "owner");
  expect(response.status).toBe(200);
  expect((await response.json()).members.people.map((person) => person.name)).toEqual(["owner", "reader"]);
  expect(fixture.refReads).toBeLessThanOrEqual(4 * (fixture.extraMembers.length + 3));
});
