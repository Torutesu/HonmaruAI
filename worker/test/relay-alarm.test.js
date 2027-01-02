import { expect, test, vi } from "vitest";
import { OrgRelay } from "../src/relay.js";

function socket(attachment) {
  return {
    readyState: 1,
    deserializeAttachment: vi.fn(() => structuredClone(attachment)),
    serializeAttachment(value) { attachment = structuredClone(value); },
    send: vi.fn(),
    close: vi.fn(function () { this.readyState = 3; }),
  };
}

function relay(sockets, first = vi.fn()) {
  let scheduled = null;
  const storage = {
    getAlarm: vi.fn(async () => scheduled),
    async setAlarm(at) { scheduled = at; },
  };
  const db = { prepare: () => ({ bind: (...args) => ({ first: () => first(...args) }) }) };
  return new OrgRelay({ getWebSockets: () => [...sockets], storage }, { DB: db });
}

const joined = { orgId: "acme/app", authed: true, agui: true, githubId: "1", userId: "alice", session: "older-session" };
const policyNotice = "This workspace asks you to sign in again.";

test.each(["live", "dropped"])("closes overdue sockets before a stalled session read (%s)", async (outcome) => {
  const now = Date.now();
  const due = socket({ ...joined, checkedAt: 1 });
  const overdue = socket({ ...joined, session: "overdue", deadline: now - 1, jam: { key: "daily" } });
  const unjoined = socket({ openedAt: now - 31_000 });
  const read = Promise.withResolvers();
  const first = vi.fn(() => read.promise);
  const instance = relay([due, overdue, unjoined], first);

  const alarm = instance.alarm();
  // Jam state can change during the read even when the socket identity stays put.
  due.serializeAttachment({ ...due.deserializeAttachment(), jam: { key: "new-jam" } });
  const noticesWhilePending = [...overdue.send.mock.calls];
  const overdueCloses = [...overdue.close.mock.calls];
  const unjoinedCloses = [...unjoined.close.mock.calls];
  if (outcome === "dropped") read.reject(new Error("synthetic D1 failure"));
  else read.resolve({});
  await alarm;

  expect(first.mock.calls).toEqual([["older-session", "acme/app"]]);
  expect(noticesWhilePending).toHaveLength(1);
  expect(JSON.parse(noticesWhilePending[0][0])).toMatchObject({ type: "RUN_ERROR", message: policyNotice, code: "session-policy" });
  expect(overdueCloses).toEqual([[1008, policyNotice]]);
  expect(unjoinedCloses).toEqual([[1001, "join timed out"]]);
  expect(unjoined.send).not.toHaveBeenCalled();
  expect(overdue.deserializeAttachment()).toMatchObject({ authed: false, jam: { key: "daily" } });
  expect(due.close).not.toHaveBeenCalled();
  expect(due.deserializeAttachment()).toMatchObject({ jam: { key: "new-jam" } });
  expect(due.deserializeAttachment().checkedAt).toBeGreaterThanOrEqual(now);
});

test("rechecks live identities and keeps the alarm set by a join during the read", async () => {
  const now = Date.now();
  const due = socket({ ...joined, checkedAt: 1 });
  const queued = socket({ ...joined, session: "queued-session", checkedAt: 1 });
  const ended = socket({ ...joined, session: "ended-session", checkedAt: 1 });
  const opening = socket({ openedAt: now });
  const read = Promise.withResolvers();
  const first = vi.fn((session) => session === "older-session" ? read.promise : { ended_at: "ended" });
  const sockets = [due, queued, ended, opening];
  const instance = relay(sockets, first);

  const alarm = instance.alarm();
  // The ongoing read belongs to the previous identity. The queued recheck
  // should also see that its socket already refreshed its sign-in.
  due.serializeAttachment({ ...joined, session: "rotated-session", checkedAt: now, jam: { key: "daily" } });
  queued.serializeAttachment({ ...joined, session: "new-queued-session", checkedAt: now });
  opening.serializeAttachment({ ...joined, session: "newly-joined", checkedAt: now });
  const deadline = now + 10_000;
  sockets.push(socket({ ...joined, session: "admitted-during-read", checkedAt: now, deadline }));
  await instance.wakeBy(deadline);
  read.resolve(null);
  await alarm;

  expect(first.mock.calls).toEqual([["older-session", "acme/app"], ["ended-session", "acme/app"]]);
  expect(due.deserializeAttachment()).toMatchObject({ session: "rotated-session", checkedAt: now, jam: { key: "daily" } });
  expect(due.close).not.toHaveBeenCalled();
  expect(queued.close).not.toHaveBeenCalled();
  expect(ended.close).toHaveBeenCalledExactlyOnceWith(1008, policyNotice);
  expect(opening.close).not.toHaveBeenCalled();
  expect(await instance.state.storage.getAlarm()).toBe(deadline);
});

test("schedules fresh sockets with one attachment read each and no session reads", async () => {
  const now = Date.now();
  const sockets = Array.from({ length: 1_000 }, () => socket({ ...joined, checkedAt: now }));
  const deadline = now + 10_000;
  sockets.push(socket({ ...joined, checkedAt: now, deadline }), socket({ openedAt: now }));
  const first = vi.fn();
  const instance = relay(sockets, first);

  await instance.alarm();

  expect(first).not.toHaveBeenCalled();
  expect(sockets.every((ws) => ws.deserializeAttachment.mock.calls.length === 1 && !ws.close.mock.calls.length)).toBe(true);
  expect(await instance.state.storage.getAlarm()).toBe(deadline);
});
