import { env } from "cloudflare:test";
import { fetchMock } from "./helpers/fetch-mock.js";
import { beforeEach, afterEach, expect, test } from "vitest";
import schemaSql from "../schema.sql?raw";
import worker from "../src/index.js";
import { messageLanguage, wantsTranslation, textFor } from "../src/translate.js";

// Each reader reads a conversation in their own language: a message in
// another language is translated for them, once, and kept.

const ORG = "cafe/translate";
const ctx = { waitUntil: (p) => p, passThroughOnException() {} };
const headers = (token) => ({ "content-type": "application/json", "x-session-token": token });
const call = (path, init, over = {}) => worker.fetch(new Request("https://example.com" + path, init), { ...env, OPENAI_API_KEY: "sk-test", ...over }, ctx);
const post = (path, token, body, over) => call(path, { method: "POST", headers: headers(token), body: JSON.stringify(body) }, over);
let toru; let mika;

beforeEach(async () => {
  await env.DB.exec(schemaSql.replace(/\n/g, " "));
  const { createSession, upsertUser, upsertMembership, upsertBusiness } = await import("../src/db.js");
  await upsertUser(env.DB, { githubId: "9901", login: "toru", name: "Toru", avatarUrl: null, locale: "ja" });
  await upsertUser(env.DB, { githubId: "9902", login: "mika", name: "Mika", avatarUrl: null, locale: "en" });
  await upsertMembership(env.DB, ORG, "9901", "admin");
  await upsertMembership(env.DB, ORG, "9902", "member");
  await upsertBusiness(env.DB, ORG, { name: "Cafe", createdBy: "9901" });
  toru = await createSession(env.DB, "9901", "a");
  mika = await createSession(env.DB, "9902", "b");
  fetchMock.activate();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

test("a message says the language it is in; names, links and emoji alone say none", () => {
  expect(messageLanguage("Autumn menu launches on the 1st")).toBe("en");
  expect(messageLanguage("ポスターの方向性をください")).toBe("ja");
  expect(messageLanguage("@hayao https://x.com/a 👍")).toBe(null);
  // Too short to name its language: left as it is (#220) — for a reader
  // who reads Latin letters, and for anyone when it is a word or three.
  expect(messageLanguage("hello!")).toBe("latn");
  expect(wantsTranslation("latn", "es", "hello!")).toBe(false);
  expect(wantsTranslation("latn", "en", "ok thanks")).toBe(false);
  expect(wantsTranslation("latn", "ja", "LGTM")).toBe(false);
  expect(wantsTranslation("latn", "ja", "ok see you at the station tomorrow")).toBe(true);
  // A few characters of kanji alone are as much Japanese as Chinese.
  expect(wantsTranslation("zh", "ja", "了解")).toBe(false);
  expect(wantsTranslation("zh", "ja", "确认一下这个文件的最新版本有没有问题，然后告诉我")).toBe(true);
  expect(wantsTranslation("ja", "ja-JP")).toBe(false);
  expect(wantsTranslation("en", "ja", "Autumn menu launches on the 1st")).toBe(true);
});

test("a translation that is the message itself, give or take punctuation, is kept as the message (#220)", async () => {
  const { sameWords } = await import("../src/translate.js");
  expect(sameWords("OK, thanks!", "ok thanks")).toBe(true);
  expect(sameWords("Ｍｅｅｔ　ａｔ　３", "Meet at 3")).toBe(true);
  expect(sameWords("Meet at 3", "Meet at 4")).toBe(false);
  const said = (await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "Autumn menu launches on the first of the month" })).json()).message;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, () => ({
    choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: "Autumn menu launches on the first of the month." }] }) } }],
  }));
  // Read in Japanese, the model gave it back unchanged but for a full stop.
  const out = await (await post("/channels/translate", mika, { orgId: ORG, channel: "b:cafe", ids: [said.id], locale: "ja" })).json();
  expect(out.translations[said.id]).toBe("Autumn menu launches on the first of the month");
});

test("a push, a preview: one message in each person's language, kept", async () => {
  const said = (await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "秋メニューは1日から" })).json()).message;
  let calls = 0;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, () => {
    calls += 1;
    return { choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: "Autumn menu from the 1st" }] }) } }] };
  });
  const row = await env.DB.prepare("SELECT * FROM channel_messages WHERE id = ?1").bind(said.id).first();
  const e = { ...env, OPENAI_API_KEY: "sk-test" };
  expect(await textFor(e, ORG, row, "mika")).toBe("Autumn menu from the 1st");
  expect(await textFor(e, ORG, row, "mika")).toBe("Autumn menu from the 1st");
  expect(calls).toBe(1);
  // Its own writer reads it as written.
  expect(await textFor(e, ORG, row, "toru")).toBe("秋メニューは1日から");
});

test("the language the reader's screen is set to wins over the profile's", async () => {
  const said = (await (await post("/channels/messages", mika, { orgId: ORG, channel: "b:cafe", body: "秋メニューは1日から" })).json()).message;
  expect(said.lang).toBe("ja");
  let asked;
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    asked = JSON.parse(opts.body);
    return { choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: "¡hola!" }] }) } }] };
  });
  // Toru's profile says Japanese; his screen says Spanish.
  const out = await (await post("/channels/translate", toru, { orgId: ORG, channel: "b:cafe", ids: [said.id], locale: "es" })).json();
  expect(out).toMatchObject({ locale: "es", translations: { [said.id]: "¡hola!" } });
  expect(asked.messages[1].content).toContain("Reader language: es");
});

test("a message in another language is translated for its reader, once; edited, it is translated again; off, never", async () => {
  const said = (await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "秋メニューは1日から、@Mika よろしく" })).json()).message;
  expect(said.lang).toBe("ja");
  const asked = [];
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, (opts) => {
    const body = JSON.parse(opts.body);
    asked.push(body);
    const items = JSON.parse(body.messages[1].content.split("\n\n")[1]).items;
    return { choices: [{ message: { content: JSON.stringify({ items: items.map((i) => ({ id: i.id, text: i.text.startsWith("秋") ? "The autumn menu starts on the 1st, @Mika thanks" : "Fixed: starts on the 2nd" })) }) } }] };
  }).times(2);
  const translate = async (token, ids) => (await (await post("/channels/translate", token, { orgId: ORG, channel: "b:cafe", ids })).json());
  expect((await translate(mika, [said.id])).translations).toEqual({ [said.id]: "The autumn menu starts on the 1st, @Mika thanks" });
  expect(asked[0].messages[1].content).toContain("Reader language: en");
  expect(asked[0].messages[0].content).toContain("Keep exactly as written: @names");
  // Kept: asked again, no model.
  expect((await translate(mika, [said.id])).translations[said.id]).toContain("autumn menu");
  expect(asked).toHaveLength(1);
  // Toru reads Japanese: his own message needs nothing.
  expect((await translate(toru, [said.id])).translations).toEqual({});
  // Edited: translated again.
  const { editMessage } = await import("../src/channels.js");
  await editMessage(env.DB, { orgId: ORG, id: said.id, authorLogin: "toru", body: "修正：2日からです" });
  const again = await translate(mika, [said.id]);
  expect(again.translations[said.id]).toBe("Fixed: starts on the 2nd");
  expect(asked).toHaveLength(2);
  // Turned off: nothing translated for her.
  await call("/me", { method: "PUT", headers: headers(mika), body: JSON.stringify({ translateMessages: false }) });
  expect(await translate(mika, [said.id])).toMatchObject({ translations: {}, off: true });
  const me = await (await call("/me", { headers: headers(mika) })).json();
  expect(me.translateMessages).toBe(false);
});

test("a slow translation of words since edited does not take the place of the new words' one", async () => {
  const { translateMessages, sourceHash } = await import("../src/translate.js");
  const { editMessage, getMessage } = await import("../src/channels.js");
  const said = (await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "秋メニューは1日から始まります" })).json()).message;
  const before = await getMessage(env.DB, ORG, said.id);
  await editMessage(env.DB, { orgId: ORG, id: said.id, authorLogin: "toru", body: "修正：秋メニューは2日からです" });
  const now = await getMessage(env.DB, ORG, said.id);
  const answer = (text) => fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" })
    .reply(200, () => ({ choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text }] }) } }] }));
  const provider = { endpoint: "https://api.openai.com/v1/chat/completions", apiKey: "sk-test", model: "gpt-test" };
  // The edited words are translated first, then the answer for the old
  // words, asked before the edit, comes back.
  answer("Fixed: the autumn menu starts on the 2nd");
  expect((await translateMessages(env.DB, ORG, [now], { locale: "en", provider })).byId[said.id]).toContain("2nd");
  answer("The autumn menu starts on the 1st");
  expect((await translateMessages(env.DB, ORG, [before], { locale: "en", provider })).byId[said.id]).toContain("1st");
  const kept = await env.DB.prepare("SELECT source_hash, body FROM message_translations WHERE org_id = ?1 AND message_id = ?2 AND locale = 'en'").bind(ORG, said.id).first();
  expect(kept).toEqual({ source_hash: sourceHash(now.body), body: "Fixed: the autumn menu starts on the 2nd" });
}, 15000);

test("what could not be translated says why: no translator, or the translator failed (#225)", async () => {
  const said = (await (await post("/channels/messages", toru, { orgId: ORG, channel: "b:cafe", body: "秋メニューは1日から" })).json()).message;
  // No translator here: nothing exists to show, and the answer says so.
  const none = await (await post("/channels/translate", mika, { orgId: ORG, channel: "b:cafe", ids: [said.id] }, { OPENAI_API_KEY: undefined })).json();
  expect(none).toMatchObject({ translations: {}, failed: { [said.id]: "no_provider" } });
  // The provider down: "provider", with nothing it said passed on.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(500, { error: { message: "sk-secret leaked" } });
  const down = await post("/channels/translate", mika, { orgId: ORG, channel: "b:cafe", ids: [said.id] });
  const text = await down.text();
  expect(down.status).toBe(200);
  expect(JSON.parse(text)).toMatchObject({ translations: {}, failed: { [said.id]: "provider" } });
  expect(text).not.toContain("sk-secret");
  // Back up: translated, and kept; nothing failed.
  fetchMock.get("https://api.openai.com").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(200, () => ({
    choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: "Autumn menu from the 1st" }] }) } }],
  }));
  const ok = await (await post("/channels/translate", mika, { orgId: ORG, channel: "b:cafe", ids: [said.id] })).json();
  expect(ok).toMatchObject({ translations: { [said.id]: "Autumn menu from the 1st" }, failed: {} });
  // Kept on the server: the next ask is answered from it, even with the
  // translator gone again.
  const kept = await (await post("/channels/translate", mika, { orgId: ORG, channel: "b:cafe", ids: [said.id] }, { OPENAI_API_KEY: undefined })).json();
  expect(kept).toMatchObject({ translations: { [said.id]: "Autumn menu from the 1st" }, failed: {} });
});

test('fresh and cached translations attest the source actually read, even if the browser captured older words (#532)', async () => {
  const { sourceHash } = await import('../src/translate.js');
  const { editMessage } = await import('../src/channels.js');
  const said = (await (await post('/channels/messages', toru, { orgId: ORG, channel: 'b:cafe', body: '木曜日から始めます' })).json()).message;
  const currentBody = '金曜日から始めます';
  await editMessage(env.DB, { orgId: ORG, id: said.id, authorLogin: 'toru', body: currentBody });
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, () => ({
    choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: 'Starts Friday' }] }) } }],
  }));
  const fresh = await (await post('/channels/translate', mika, { orgId: ORG, channel: 'b:cafe', ids: [said.id], locale: 'en' })).json();
  expect(fresh.translations[said.id]).toBe('Starts Friday');
  expect(fresh.sourceHashes[said.id]).toBe(sourceHash(currentBody));
  expect(fresh.sourceHashes[said.id]).not.toBe(sourceHash(said.body));
  const cached = await (await post('/channels/translate', mika, { orgId: ORG, channel: 'b:cafe', ids: [said.id], locale: 'en' }, { OPENAI_API_KEY: undefined })).json();
  expect(cached.sourceHashes).toEqual(fresh.sourceHashes);
  expect(cached.translations).toEqual(fresh.translations);
  await editMessage(env.DB, { orgId: ORG, id: said.id, authorLogin: 'toru', body: said.body });
  const reverted = await (await post('/channels/translate', mika, { orgId: ORG, channel: 'b:cafe', ids: [said.id], locale: 'en' }, { OPENAI_API_KEY: undefined })).json();
  expect(reverted.translations[said.id]).toBeUndefined();
  expect(reverted.sourceHashes[said.id]).toBeUndefined();
});

test('sidebar keeps canonical preview available while the viewer disables cached translations (#533)', async () => {
  const { sourceHash } = await import('../src/translate.js');
  const said = (await (await post('/channels/messages', toru, { orgId: ORG, channel: 'b:cafe', body: '金曜日から始めます' })).json()).message;
  await env.DB.prepare('INSERT INTO message_translations (org_id, message_id, locale, source_hash, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
    .bind(ORG, said.id, 'en', sourceHash(said.body), 'Starts Friday', new Date().toISOString()).run();
  const read = async () => (await (await call(`/channels?orgId=${encodeURIComponent(ORG)}`, { headers: headers(mika) }, { OPENAI_API_KEY: undefined })).json()).activity.find(a => a.channel === 'b:cafe');
  expect(await read()).toMatchObject({ preview: 'Starts Friday', originalPreview: said.body });
  await call('/me', { method: 'PUT', headers: headers(mika), body: JSON.stringify({ translateMessages: false }) });
  expect(await read()).toMatchObject({ preview: said.body, originalPreview: said.body });
});

test('large preview lists keep cache hits within the D1 parameter limit', async () => {
  const { sourceHash, translateMessages } = await import('../src/translate.js');
  const body = '金曜日から始めます';
  const rows = Array.from({ length: 99 }, (_, i) => ({ id: `preview-${i}`, body }));
  const insert = env.DB.prepare('INSERT INTO message_translations (org_id, message_id, locale, source_hash, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)');
  const keep = (id, text, { orgId = ORG, locale = 'en', source = body } = {}) =>
    insert.bind(orgId, id, locale, sourceHash(source), text, new Date().toISOString());
  await env.DB.batch([
    ...rows.map(({ id }) => keep(id, `Starts Friday (${id})`)),
    keep('edited', 'Starts Thursday', { source: '木曜日から始めます' }),
    keep('other-workspace', 'Another workspace', { orgId: 'elsewhere' }),
    keep('other-language', 'Empieza el viernes', { locale: 'es' }),
  ]);
  // Enforce the production limit while executing the lookup against local D1.
  const db = {
    prepare: (sql) => ({
      bind: (...args) => args.length <= 100
        ? env.DB.prepare(sql).bind(...args)
        : { all: async () => { throw new Error('D1 parameter limit exceeded'); } },
    }),
  };
  const misses = ['edited', 'other-workspace', 'other-language', 'uncached'];
  const read = [...rows, rows[0], ...misses.map(id => ({ id, body }))];
  const out = await translateMessages(db, ORG, read, { locale: 'en-US', provider: null });
  expect(out).toEqual({
    byId: Object.fromEntries(rows.map(({ id }) => [id, `Starts Friday (${id})`])),
    called: false,
    failed: Object.fromEntries(misses.map(id => [id, 'no_provider'])),
  });
});

test('the sidebar never waits on the model: a new preview goes out as written, translated past the response for the next read (#845)', async () => {
  const said = (await (await post('/channels/messages', toru, { orgId: ORG, channel: 'b:cafe', body: '金曜日から始めます' })).json()).message;
  let calls = 0;
  fetchMock.get('https://api.openai.com').intercept({ path: '/v1/chat/completions', method: 'POST' }).reply(200, () => {
    calls += 1;
    return { choices: [{ message: { content: JSON.stringify({ items: [{ id: said.id, text: 'Starts Friday' }] }) } }] };
  });
  const pending = [];
  const later = { waitUntil: (p) => { pending.push(p); return p; }, passThroughOnException() {} };
  const read = async () => (await (await worker.fetch(new Request(`https://example.com/channels?orgId=${encodeURIComponent(ORG)}`, { headers: headers(mika) }), { ...env, OPENAI_API_KEY: 'sk-test' }, later)).json()).activity.find(a => a.channel === 'b:cafe');
  // Answered with what is already known: the message as written.
  expect(await read()).toMatchObject({ preview: said.body, originalPreview: said.body });
  await Promise.all(pending);
  expect(calls).toBe(1);
  // Kept by the work past the response: the next read has it, no model.
  expect(await read()).toMatchObject({ preview: 'Starts Friday', originalPreview: said.body });
  await Promise.all(pending);
  expect(calls).toBe(1);
});
