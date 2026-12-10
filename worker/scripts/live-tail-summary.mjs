// Temporary outage diagnosis (not for main): reads `wrangler tail --format json`
// output from a file and prints only aggregates — outcome and status by data
// centre and path shape, and scrubbed exception / error-log text. No tokens,
// ids, emails or message text: the repo is public.
import { readFileSync } from "node:fs";

const raw = readFileSync(process.argv[2], "utf8");
const events = [];
let depth = 0, start = -1, inStr = false, esc = false;
for (let i = 0; i < raw.length; i++) {
  const c = raw[i];
  if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
  if (c === '"') { inStr = true; continue; }
  if (c === "{") { if (depth === 0) start = i; depth++; }
  else if (c === "}") { depth--; if (depth === 0 && start >= 0) { try { events.push(JSON.parse(raw.slice(start, i + 1))); } catch { /* skip */ } start = -1; } }
}

const scrub = (s) => String(s ?? "")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<uuid>")
  .replace(/\b[0-9a-z_-]{16,}\b/gi, "<id>")
  .replace(/\d{4,}/g, "<n>")
  .slice(0, 160);
const shape = (url) => {
  try {
    return new URL(url).pathname.split("/").map((p) => (p.length > 12 || /\d/.test(p) ? ":x" : p)).join("/") || "/";
  } catch { return "?"; }
};
const count = (map, key) => map.set(key, (map.get(key) || 0) + 1);

const byOutcome = new Map(), byPath = new Map(), errs = new Map();
for (const e of events) {
  const req = e.event?.request;
  const colo = req?.cf?.colo || "-";
  const status = e.event?.response?.status ?? "-";
  const kind = req ? "fetch" : (e.event?.cron ? "cron" : (e.event?.type || "other"));
  count(byOutcome, `${kind} | ${colo} | ${e.outcome} | ${status}`);
  if (req) count(byPath, `${req.method} ${shape(req.url)} | ${e.outcome} | ${status}`);
  for (const x of e.exceptions || []) count(errs, `exception ${x.name}: ${scrub(x.message)}`);
  for (const l of e.logs || []) if (l.level === "error" || l.level === "warn") count(errs, `${l.level}: ${scrub([].concat(l.message).map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join(" "))}`);
}
const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `| ${v} | ${k} |`);
console.log(`## Live tail: ${events.length} events`);
console.log("\n| n | kind \\| colo \\| outcome \\| status |\n| --- | --- |"); console.log(top(byOutcome, 60).join("\n"));
console.log("\n| n | path \\| outcome \\| status |\n| --- | --- |"); console.log(top(byPath, 60).join("\n"));
console.log("\n| n | error |\n| --- | --- |"); console.log(top(errs, 40).join("\n"));
