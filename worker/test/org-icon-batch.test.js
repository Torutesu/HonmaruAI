import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { iconsFor, iconUrl } from "../src/orgIcon.js";

async function addIcon(id, mediaId = `icon-${id}`) {
  await env.DB.prepare(
    "INSERT INTO org_icons (org_id, media_id, content_type, updated_at) VALUES (?, ?, 'image/png', '2026-01-01')"
  ).bind(id, mediaId).run();
}

function readIcons(shouldFail = () => false) {
  const reads = [];
  const db = {
    prepare(sql) {
      const statement = env.DB.prepare(sql);
      return {
        bind(...ids) {
          const bound = statement.bind(...ids);
          const read = async (method) => {
            reads.push({ method, ids });
            if (shouldFail(method, ids)) throw new Error("icon read unavailable");
            return bound[method]();
          };
          return { all: () => read("all"), first: () => read("first") };
        },
      };
    },
  };
  return { reads, lookup: (ids) => iconsFor(db, ids) };
}

test("loads only requested icons and handles missing or unusual workspace IDs", async () => {
  const { reads, lookup } = readIcons();
  expect(await lookup([])).toEqual({});
  expect(reads).toEqual([]);

  const unusual = "repo/雪's (team)";
  await addIcon(unusual, "logo");
  await addIcon("__proto__", "proto-logo");
  await addIcon("empty-logo", "");
  await addIcon("other-workspace");

  const ids = [unusual, "__proto__", "missing", "constructor", "toString", "empty-logo"];
  const icons = await lookup([...ids, unusual]);
  expect(Object.entries(icons).sort()).toEqual([["__proto__", "proto-logo"], [unusual, "logo"]]);
  for (const id of ["missing", "constructor", "toString", "empty-logo", "other-workspace"]) {
    expect(iconUrl("https://example.invalid", icons[id])).toBeNull();
  }
  expect(reads).toEqual([{ method: "all", ids }]);
});

test("keeps each read within the D1 parameter limit without leaving out later workspaces", async () => {
  const { reads, lookup } = readIcons();
  const ids = Array.from({ length: 205 }, (_, i) => `workspace-${i}`);
  await addIcon(ids[0]);
  await addIcon(ids[100]);
  await addIcon(ids[204]);

  expect(await lookup([...ids, ids[0]])).toEqual({
    [ids[0]]: `icon-${ids[0]}`,
    [ids[100]]: `icon-${ids[100]}`,
    [ids[204]]: `icon-${ids[204]}`,
  });
  expect(reads).toEqual([
    { method: "all", ids: ids.slice(0, 100) },
    { method: "all", ids: ids.slice(100, 200) },
    { method: "all", ids: ids.slice(200) },
  ]);
});

test("recovers other icons when a batch and one individual read fail", async () => {
  const ids = Array.from({ length: 102 }, (_, i) => `workspace-${i}`);
  const { reads, lookup } = readIcons((method, bound) => bound.includes(ids[0]));
  await addIcon(ids[0]);
  await addIcon(ids[1]);
  await addIcon(ids[101]);

  expect(await lookup(ids)).toEqual({
    [ids[1]]: `icon-${ids[1]}`,
    [ids[101]]: `icon-${ids[101]}`,
  });
  expect(reads.filter((read) => read.method === "all").map((read) => read.ids)).toEqual([
    ids.slice(0, 100),
    ids.slice(100),
  ]);
  expect(reads.filter((read) => read.method === "first").map((read) => read.ids)).toEqual(
    ids.slice(0, 100).map((id) => [id])
  );
});

test("returns an empty icon map when every read fails", async () => {
  const { lookup } = readIcons(() => true);
  expect(await lookup(["workspace-with-unavailable-icon"])).toEqual({});
});
