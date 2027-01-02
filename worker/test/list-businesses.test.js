import { expect, test, vi } from "vitest";
import { listBusinesses } from "../src/db.js";

const orgId = "test/workspace";
const options = { viewer: "viewer" };

function room(slug, logins) {
  return {
    slug, name: slug, created_by: "owner", created_at: "2026-01-01",
    private: 1, member_count: logins.length, member_logins: logins.join("\n"),
  };
}

function roomDb(...rooms) {
  return { prepare: () => ({ bind: () => ({ all: async () => ({ results: rooms }) }) }) };
}

test("overlapping private Rooms compute each member key once per listing and keep roster order", async () => {
  const db = roomDb(room("first", ["viewer", "other"]), room("second", ["other", "viewer", "third"]));
  const keyFor = async (login) => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(login));
    return Array.from(new Uint8Array(bytes).slice(0, 8), byte => byte.toString(16).padStart(2, "0")).join("");
  };
  const [viewer, other, third] = await Promise.all(["viewer", "other", "third"].map(keyFor));
  const expected = [
    { slug: "first", name: "first", createdBy: "owner", createdAt: "2026-01-01", private: true, memberCount: 2, memberKeys: [viewer, other] },
    { slug: "second", name: "second", createdBy: "owner", createdAt: "2026-01-01", private: true, memberCount: 3, memberKeys: [other, viewer, third] },
  ];
  const digest = vi.spyOn(crypto.subtle, "digest");
  try {
    expect(await listBusinesses(db, orgId, options)).toEqual(expected);
    expect(digest).toHaveBeenCalledTimes(3);
    digest.mockClear();
    expect(await listBusinesses(db, orgId, options)).toEqual(expected);
    expect(digest).toHaveBeenCalledTimes(3);
  } finally {
    digest.mockRestore();
  }
});

test("a member key failure rejects the listing and a fresh listing retries", async () => {
  const db = roomDb(room("first", ["viewer"]), room("second", ["viewer"]));
  const failure = new Error("member key unavailable");
  const digest = vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(failure);
  try {
    await expect(listBusinesses(db, orgId, options)).rejects.toBe(failure);
    const rooms = await listBusinesses(db, orgId, options);
    expect(rooms).toHaveLength(2);
    expect(rooms[0].memberKeys).toHaveLength(1);
    expect(rooms[1].memberKeys).toEqual(rooms[0].memberKeys);
  } finally {
    digest.mockRestore();
  }
});
