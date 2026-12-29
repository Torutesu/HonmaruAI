import { createMcpClient, mcpEndpoint } from "./client.js";
import { formatGatewayStatus, getGatewayStatus, installGatewayService, runGatewayForeground } from "./gateway.js";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { generateTableSdk, generateTableSdkFromContract } from "./sdk.js";

const HELP = `Honmaru workspace CLI

Usage:
  honmaru workspace tools [--json] [--api-url URL]
  honmaru workspace call <tool> [--args JSON] [--api-url URL]
  honmaru workspace app list
  honmaru workspace app read <app-id>
  honmaru workspace skill list
  honmaru workspace skill get <skill-id>
  honmaru workspace skill create --from <SKILL.md|directory> [--visibility private|workspace]
  honmaru workspace skill update <skill-id> --from <SKILL.md|directory> --expected-updated-at ISO
  honmaru workspace skill shares list <skill-id>
  honmaru workspace skill shares revoke <skill-id> <share-id> --confirm
  honmaru workspace skill share-link create <skill-id> --org-id ORG [--expires-in-days 1|7|30|90] --confirm
  honmaru workspace skill share-link import --org-id ORG --token-env ENV_NAME [--agent ID] --confirm
  honmaru workspace skill publish <skill-id> --version N --confirm
  honmaru workspace skill unpublish <skill-id> --version N
  honmaru workspace skill installed|shareable --agent <agent-id>
  honmaru workspace skill install <skill-id> --agent <agent-id>
  honmaru workspace skill uninstall <skill-id> --agent <agent-id>
  honmaru workspace skill share <skill-id,...> --to-agent <agent-id,...> --confirm
  honmaru workspace skill agent list <agent-id>
  honmaru workspace skill agent add <agent-id> <skill-id>
  honmaru workspace skill agent remove <agent-id> <skill-id>
  honmaru workspace app action list [<app-id>]
  honmaru workspace app action run <app-id> <name> --version N --gateway-id NODE --request-id ID --input JSON
  honmaru workspace app action read <app-id> <job-id>
  honmaru workspace room discover [--query TEXT] [--limit N] [--offset N] [--joined]
  honmaru workspace room join <room-id>
  honmaru workspace room leave <room-id>
  honmaru workspace room list [--query TEXT] [--type channel|dm|group] [--limit N] [--cursor CURSOR] [--archived]
  honmaru workspace room mute|unmute <room-id>
  honmaru workspace room reorder --rooms ROOM,ROOM,...
  honmaru workspace room member list <room-id>
  honmaru workspace room member add|remove <room-id> --members REF,REF [--relation admin|member]
  honmaru workspace room agent access <room-id> <agent-id>
  honmaru workspace room agent add <room-id> <agent-id> [--grant-access | --grant-access-members REF,REF] [--acknowledge-external-processing]
  honmaru workspace room agent remove <room-id> <agent-id>
  honmaru workspace room get <room-id>
  honmaru workspace room visual status|remove <room-id> [--org-id ORG]
  honmaru workspace room visual upload <room-id> --path IMAGE [--org-id ORG] [--content-type MIME]
  honmaru workspace room update <room-id> [--name NAME] [--mentioned-only true|false] [--main-agent ID|auto] [--icon-color COLOR]
  honmaru workspace room visibility set <room-id> --scope public|private --version N
  honmaru workspace room guidelines get <room-id>
  honmaru workspace room guidelines set <room-id> --body TEXT --version N
  honmaru workspace room rename <room-id> --name NAME
  honmaru workspace room archive <room-id>
  honmaru workspace room unarchive <room-id>
  honmaru workspace room create --name NAME --scope public|private --request-id ID [--members REF,REF]
  honmaru workspace room read <room-id> [--limit N] [--cursor CURSOR]
  honmaru workspace timeline list [--unread] [--limit N]
  honmaru workspace timeline count|get <item-key>
  honmaru workspace timeline read <item-key>|all
  honmaru workspace timeline pin|unpin <item-key>
  honmaru workspace message search <query> [--limit N] [--cursor CURSOR]
  honmaru workspace message get <message-id>
  honmaru workspace message edit <room-id> <message-id> --body TEXT --version N [--acknowledge-dlp]
  honmaru workspace message delete <room-id> <message-id> --version N [--with-replies]
  honmaru workspace message forward <message-id> --to CONVERSATION --request-id ID [--comment TEXT]
  honmaru workspace message send --room ROOM --text TEXT --request-id ID [--thread ROOT] [--reply-to MESSAGE]
  honmaru workspace reaction get <message-id>
  honmaru workspace reaction add <message-id> --emoji EMOJI
  honmaru workspace reaction remove <message-id> --emoji EMOJI
  honmaru workspace thread get <room-id> <root-id> [--limit N] [--cursor CURSOR]
  honmaru workspace thread create <room-id> --text TEXT --request-id ID [--file-ids ID,...]
  honmaru workspace file conversation get|open <file-id>
  honmaru workspace thread msg <room-id> <root-id> --text TEXT --request-id ID [--reply-to MESSAGE]
  honmaru workspace thread rename <room-id> <root-id> --title TITLE --version N
  honmaru workspace thread mute|unmute <room-id> <root-id>
  honmaru workspace thread status|follow|leave <room-id> <root-id> [--org-id ORG]
  honmaru workspace thread pin|unpin <room-id> <root-id>
  honmaru workspace agent wake grants [--org-id ORG]
  honmaru workspace agent wake revoke <grant-id> --confirm [--org-id ORG]
  honmaru workspace agent connections list <agent-id> [--workflow] [--org-id ORG]
  honmaru workspace agent connections app grant|revoke <agent-id> --server NAME --confirm
  honmaru workspace agent connections native grant|revoke <agent-id> --source notion|github|slack [--scope member|workspace] [--share-with-agent] --confirm
  honmaru workspace agent connections remote|remote-tool grant|revoke <agent-id> --server-id ID [--tool NAME] --confirm
  honmaru workspace agent connections custom-api grant|revoke <agent-id> --app-id ID --connection NAME --confirm
  honmaru workspace agent members list <agent-id> [--org-id ORG]
  honmaru workspace agent members set <agent-id> <member-ref> --role admin|member|none --version N --confirm
  honmaru workspace agent peers list <agent-id> [--org-id ORG]
  honmaru workspace agent peers set <agent-id> <member-agent-id> --role member|none --version N --confirm
  honmaru workspace agent ownership transfer <agent-id> <member-ref> --version N --confirm
  honmaru workspace table list
  honmaru workspace table contract publish <table-id> --expected-updated-at ISO [--org-id ORG]
  honmaru workspace table contract list <table-id> [--org-id ORG]
  honmaru workspace sdk generate <table-id> --out <file.ts> [--contract-version SHA256 --org-id ORG]
  honmaru workspace row list <table-id> [--query TEXT] [--where JSON] [--sort FIELD] [--limit N] [--offset N]
  honmaru workspace row create <table-id> --values JSON
  honmaru workspace row update <table-id> <row-id> --values JSON [--expected-updated-at ISO]
  honmaru workspace workflow list
  honmaru workspace workflow show <workflow-id>
  honmaru workspace workflow create --name NAME --trigger JSON --steps JSON --draft
  honmaru workspace workflow update <workflow-id> --expected-updated-at ISO [--name NAME] [--trigger JSON] [--steps JSON]
  honmaru workspace workflow pause <workflow-id> --expected-updated-at ISO
  honmaru workspace workflow run <workflow-id> [--text TEXT]
  honmaru workspace workflow runs <workflow-id> [--limit N]
  honmaru workspace workflow run-detail <workflow-id> <run-id>
  honmaru workspace workflow cancel <workflow-id> <run-id> --expected-started-at ISO
  honmaru workspace workflow revisions <workflow-id> [--before N]
  honmaru workspace workflow restore <workflow-id> --revision N --expected-updated-at ISO [--confirm-auto-paused]
  honmaru workspace workflow resume <workflow-id> --generation TOKEN
  honmaru workspace workflow recover <workflow-id> <run-id> --expected-started-at ISO --confirm-no-replay
  honmaru workspace workflow held-events <workflow-id> [--offset N]
  honmaru workspace workflow held-event <workflow-id> <event-id>
  honmaru workspace workflow discard-held|replay-held <workflow-id> --event-ids ID,ID
  honmaru workspace workflow webhook-rotate|webhook-revoke <workflow-id> --expected-updated-at ISO [--expected-secret-env ENV_NAME]
  honmaru workspace followup list [--room ROOM]
  honmaru workspace followup schedule --room ROOM --instruction TEXT --minutes N
  honmaru workspace file list --scope ROOM|all [--query TEXT] [--limit N]
  honmaru workspace folders list --scope ROOM [--directory PATH] [--origin human|agent|unknown] [--limit N]
  honmaru workspace file read <file-id> --version N
  honmaru workspace file upload --scope ROOM --path REMOTE_PATH --source LOCAL_PATH --request-id file-UUID [--content-type MIME]
  honmaru workspace file copy <file-id> --scope ROOM --path REMOTE_PATH --request-id file-UUID [--version N]
  honmaru workspace file download <file-id> [--version N] [--output PATH | --dir DIRECTORY] [--force]
  honmaru workspace file export <file-id> --format pdf|docx --gateway-id NODE [--version N] [--dest /workspace/shared/PATH|/workspace/rooms/ROOM/PATH | --output PATH] [--timeout-seconds N] [--request-id ID]
  honmaru workspace file versions <file-id> [--before N] [--limit N]
  honmaru workspace file create --scope ROOM --path PATH --request-id file-UUID --text TEXT --content-type MIME
  honmaru workspace file update <file-id> --expected-version N --text TEXT
  honmaru workspace file delete <file-id> --expected-version N
  honmaru workspace file revert <file-id> --version N --expected-version N
  honmaru workspace file share request <file-id> --version N --request-id share-UUID [--expires-in 86400|604800|2592000] [--allow-download]
  honmaru workspace file share requests [--file-id FILE_ID]
  honmaru workspace file share approve <request-id> --org-id ORG --confirm
  honmaru workspace file share decline <request-id> --org-id ORG --confirm
  honmaru workspace file share revoke <share-id> --org-id ORG --confirm
  honmaru workspace file purge <file-id> --org-id ORG --reason TEXT --version N|--expected-version N --confirm
  honmaru workspace member list
  honmaru workspace playbook read
  honmaru workspace decision pending [--direction mine|sent]
  honmaru workspace decision read <card-id>
  honmaru workspace decision search <query>
  honmaru workspace decision request --title TEXT [--to PERSON] [--summary TEXT] [--context TEXT]
  honmaru workspace execution node list
  honmaru workspace execution run --gateway-id NODE --request-id ID --code JS --input JSON
  honmaru workspace execution read <job-id>
  honmaru workspace execution cancel <job-id>

Environment:
  HONMARU_API_URL       HTTPS API origin for your Honmaru workspace
  HONMARU_APP_URL       Honmaru app origin for generated share links (default: https://app.honmaruai.com)
  HONMARU_API_TOKEN       Active agent token created under Studio → API
  HONMARU_SESSION_TOKEN   Signed-in human session token (Room visuals, Thread follow state, Agent wake grants/connections/collaboration, file administration, Skill shares, pinned contracts)
  HONMARU_ORG_ID          Workspace id for commands that address a specific workspace

Agent workspace operations use the API token. Agent wake grant/connection/collaboration administration, Room visual changes, Thread follow state, public file-share
decisions, permanent file purges, and Skill share-link create/import require a human session
token; they never use the agent token. Skill import bearer tokens are read from the named
--token-env variable, never from a positional argument.
`;

const GATEWAY_HELP = `Honmaru local execution gateway

Usage:
  honmaru gateway status [--json]
  honmaru gateway run
  honmaru gateway install --config /absolute/path/service.json --confirm
  honmaru gateway repair --config /absolute/path/service.json --confirm
  honmaru gateway upgrade --config /absolute/path/service.json --confirm

Environment:
  HONMARU_API_URL          HTTPS API origin for your Honmaru workspace
  HONMARU_GATEWAY_TOKEN    Node token created under Studio → Harness → Execution nodes

The gateway polls for isolated jobs and connects outbound. It does not open an
inbound port. Stop it with Ctrl+C. Do not pass the node token as a command-line
argument.

Install, repair and upgrade replace the local runtime snapshot and restart the macOS LaunchAgent. Review the service configuration first; the installer requires the referenced token file to be owned by the current user and inaccessible to group or other users, and never puts token contents in process arguments.
The status command reports the macOS LaunchAgent state without reading or printing credentials.
`;

const ALIAS_VALUE_FLAGS = new Set([
  "query", "where", "sort", "limit", "offset", "values", "expected-updated-at",
  "text", "body", "comment", "room", "rooms", "instruction", "minutes", "scope", "origin", "type", "created-by", "mentioned-only", "main-agent", "icon-color", "relation",
  "direction", "title", "name", "members", "grant-access-members", "role", "to", "summary", "context", "priority",
  "from", "visibility", "owner", "expected-updated-at",
  "since", "until", "directory", "order", "cursor", "version", "before", "offset", "trigger", "steps",
  "agent", "to-agent",
  "gateway-id", "request-id", "code", "input", "app-id", "server", "server-id", "tool", "connection", "out", "output", "dir", "dest", "format", "timeout-seconds", "expected-started-at", "expected-updated-at", "expected-secret", "expected-secret-env", "event-ids", "generation", "revision",
  "path", "content-type", "expected-version", "thread", "reply-to", "file-ids", "emoji", "source", "expires-in", "expires-in-days", "file-id", "org-id", "reason", "token-env", "contract-version",
]);
const ALIAS_BOOLEAN_FLAGS = new Set(["direct-only", "include-deleted", "force", "joined", "archived", "unread", "confirm", "confirm-auto-paused", "confirm-no-replay", "draft", "allow-download", "grant-access", "acknowledge-external-processing", "acknowledge-dlp", "with-replies", "published-only", "workflow", "share-with-agent"]);

async function readSkillSource(source) {
  const root = resolve(source);
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink()) throw new Error("Skill source paths cannot be symbolic links.");
  if (!rootInfo.isDirectory() && !rootInfo.isFile()) throw new Error("--from must point to a SKILL.md file or a directory.");
  const files = [];
  if (rootInfo.isFile()) {
    const bytes = await readFile(root);
    if (bytes.byteLength > 65536) throw new Error("SKILL.md must be at most 64 KiB.");
    return { skillMarkdown: decodeSkillMarkdown(bytes), files: [] };
  }
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === "__MACOSX") continue;
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("Skill directories cannot contain symbolic links.");
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) {
        const bytes = await readFile(path);
        const packagePath = relative(root, path).split(sep).join("/");
        if (packagePath === "SKILL.md") {
          if (bytes.byteLength > 65536) throw new Error("SKILL.md must be at most 64 KiB.");
          files.push({ path: packagePath, bytes, skillMarkdown: true });
        } else {
          if (bytes.byteLength > 1024 * 1024) throw new Error(`Skill support file exceeds 1 MiB: ${packagePath}`);
          files.push({ path: packagePath, bytes });
        }
        if (files.length > 64 || files.reduce((sum, file) => sum + file.bytes.byteLength, 0) > 8 * 1024 * 1024) throw new Error("Skill package exceeds 64 files or 8 MiB.");
      } else throw new Error(`Unsupported Skill package entry: ${entry.name}`);
    }
  };
  await walk(root);
  const main = files.find(file => file.path === "SKILL.md");
  if (!main) throw new Error("Skill directory must contain SKILL.md at its root.");
  return { skillMarkdown: decodeSkillMarkdown(main.bytes), files: files.filter(file => !file.skillMarkdown).map(file => ({ path: file.path, base64: file.bytes.toString("base64") })) };
}

function decodeSkillMarkdown(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("SKILL.md must contain valid UTF-8 text."); }
}

function parseOptions(args, { allowArgs = false, allowWorkspaceFlags = false } = {}) {
  const options = { json: false };
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--api-url") {
      if (!args[i + 1]) throw new Error("--api-url needs a value.");
      options.apiUrl = args[++i];
    } else if (arg === "--args" && allowArgs) {
      if (!args[i + 1]) throw new Error("--args needs a JSON object.");
      try { options.args = JSON.parse(args[++i]); }
      catch { throw new Error("--args must be valid JSON."); }
    } else if (allowWorkspaceFlags && ALIAS_VALUE_FLAGS.has(arg.slice(2)) && arg.startsWith("--")) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${arg} needs a value.`);
      const key = arg.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      options[key] = args[++i];
    } else if (allowWorkspaceFlags && ALIAS_BOOLEAN_FLAGS.has(arg.slice(2)) && arg.startsWith("--")) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      options[key] = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else positional.push(arg);
  }
  return { options, positional };
}

function objectOption(options, key, fallback = undefined) {
  if (options[key] === undefined) return fallback;
  let value;
  try { value = JSON.parse(options[key]); }
  catch { throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be valid JSON.`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be a JSON object.`);
  }
  return value;
}

function jsonValueOption(options, key) {
  if (options[key] === undefined) return undefined;
  try { return JSON.parse(options[key]); }
  catch { throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be valid JSON.`); }
}

function integerOption(options, key, { min = 0, max = Number.MAX_SAFE_INTEGER, required = false } = {}) {
  const raw = options[key];
  if (raw === undefined) {
    if (required) throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required.`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function numberOption(options, key, { min = 0, max = Number.MAX_VALUE, required = false } = {}) {
  const raw = options[key];
  if (raw === undefined) {
    if (required) throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required.`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be a number from ${min} to ${max}.`);
  }
  return value;
}

function onlyFlags(options, allowed) {
  for (const key of Object.keys(options)) {
    if (!["json", "apiUrl", ...allowed].includes(key)) throw new Error(`Unknown option for this command: --${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.`);
  }
}

function positionalCount(positional, exact, usage) {
  if (positional.length !== exact) throw new Error(`Usage: ${usage}`);
}

async function resolveWorkspaceCommand(resource, operation, positional, options, env = process.env) {
  const pair = `${resource || ""} ${operation || ""}`.trim();
  switch (pair) {
    case "timeline list": {
      onlyFlags(options, ["unread", "limit"]); positionalCount(positional, 0, "honmaru workspace timeline list [--unread] [--limit N]");
      const args = {};
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      if (limit !== undefined) args.limit = limit;
      if (options.unread) args.unread = true;
      return { tool: "timeline_list", args };
    }
    case "timeline count":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace timeline count");
      return { tool: "timeline_count", args: {} };
    case "timeline get":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace timeline get <item-key>");
      return { tool: "timeline_get", args: { key: positional[0] } };
    case "timeline read":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace timeline read <item-key>|all");
      return positional[0] === "all"
        ? { tool: "timeline_read_all", args: {} }
        : { tool: "timeline_read", args: { key: positional[0] } };
    case "timeline pin":
    case "timeline unpin":
      onlyFlags(options, []); positionalCount(positional, 1, `honmaru workspace timeline ${operation} <item-key>`);
      return { tool: "timeline_pin", args: { key: positional[0], pinned: operation === "pin" } };
    case "room list": {
      onlyFlags(options, ["query", "type", "cursor", "limit", "archived"]); positionalCount(positional, 0, "honmaru workspace room list [--archived] [options]");
      if (options.archived) {
        if (options.type !== undefined || options.cursor !== undefined) throw new Error("--type and --cursor cannot be combined with --archived.");
        const args = {};
        if (options.query !== undefined) args.query = options.query;
        const limit = integerOption(options, "limit", { min: 1, max: 50 });
        if (limit !== undefined) args.limit = limit;
        return { tool: "list_archived_rooms", args };
      }
      if (options.type !== undefined && !["channel", "dm", "group"].includes(options.type)) throw new Error("--type must be channel, dm, or group.");
      const args = {};
      for (const key of ["query", "type", "cursor"]) if (options[key] !== undefined) args[key] = options[key];
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      if (limit !== undefined) args.limit = limit;
      return { tool: "list_conversations", args };
    }
    case "room discover": {
      onlyFlags(options, ["query", "limit", "offset", "joined"]); positionalCount(positional, 0, "honmaru workspace room discover [--query TEXT] [--limit N] [--offset N] [--joined]");
      const args = {};
      if (options.query !== undefined) args.query = options.query;
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      const offset = integerOption(options, "offset", { min: 0, max: 10000 });
      if (limit !== undefined) args.limit = limit;
      if (offset !== undefined) args.offset = offset;
      if (options.joined) args.joined = true;
      return { tool: "discover_public_rooms", args };
    }
    case "room join":
    case "room leave":
      onlyFlags(options, []); positionalCount(positional, 1, `honmaru workspace room ${operation} <room-id>`);
      return { tool: operation === "join" ? "join_public_room" : "leave_public_room", args: { conversationId: positional[0] } };
    case "room mute":
    case "room unmute":
      onlyFlags(options, []); positionalCount(positional, 1, `honmaru workspace room ${operation} <room-id>`);
      return { tool: "set_room_muted", args: { conversationId: positional[0], muted: operation === "mute" } };
    case "room reorder": {
      onlyFlags(options, ["rooms"]); positionalCount(positional, 0, "honmaru workspace room reorder --rooms ROOM,ROOM,...");
      if (typeof options.rooms !== "string" || !options.rooms.trim()) throw new Error("--rooms is required.");
      const conversationIds = [...new Set(options.rooms.split(",").map(value => value.trim()).filter(Boolean))];
      if (!conversationIds.length || conversationIds.length > 200) throw new Error("--rooms needs 1 to 200 unique room IDs.");
      if (conversationIds.length !== options.rooms.split(",").map(value => value.trim()).filter(Boolean).length) throw new Error("--rooms cannot contain duplicate room IDs.");
      return { tool: "reorder_rooms", args: { conversationIds } };
    }
    case "room member": {
      const [action, ...target] = positional;
      if (action === "list") {
        onlyFlags(options, []); positionalCount(target, 1, "honmaru workspace room member list <room-id>");
        return { tool: "list_room_members", args: { conversationId: target[0] } };
      }
      if (action === "add" || action === "remove") {
        onlyFlags(options, action === "add" ? ["members", "relation"] : ["members"]);
        positionalCount(target, 1, `honmaru workspace room member ${action} <room-id> --members REF,REF`);
        if (typeof options.members !== "string" || !options.members.trim()) throw new Error("--members is required.");
        const memberRefs = options.members.split(",").map(value => value.trim()).filter(Boolean);
        if (!memberRefs.length || memberRefs.length > 100) throw new Error("--members needs 1 to 100 member references.");
        if (new Set(memberRefs).size !== memberRefs.length) throw new Error("--members cannot contain duplicate references.");
        if (action === "add" && options.relation !== undefined && !["admin", "member"].includes(options.relation)) throw new Error("--relation must be admin or member.");
        const args = { conversationId: target[0], memberRefs };
        if (action === "add" && options.relation !== undefined) args.relation = options.relation;
        return { tool: action === "add" ? "add_room_members" : "remove_room_members", args };
      }
      throw new Error("Usage: honmaru workspace room member list|add|remove.");
    }
    case "room agent": {
      const [action, ...target] = positional;
      if (action === "access") {
        onlyFlags(options, []); positionalCount(target, 2, "honmaru workspace room agent access <room-id> <agent-id>");
        return { tool: "get_room_agent_access", args: { conversationId: target[0], agentId: target[1] } };
      }
      if (action === "add") {
        onlyFlags(options, ["grantAccess", "grantAccessMembers", "acknowledgeExternalProcessing"]); positionalCount(target, 2, "honmaru workspace room agent add <room-id> <agent-id> [--grant-access | --grant-access-members REF,REF] [--acknowledge-external-processing]");
        if (options.grantAccess === true && options.grantAccessMembers !== undefined) throw new Error("Choose either --grant-access or --grant-access-members, not both.");
        const args = { conversationId: target[0], agentId: target[1] };
        if (options.grantAccess === true) args.grantAccess = true;
        if (options.grantAccessMembers !== undefined) {
          if (typeof options.grantAccessMembers !== "string" || !options.grantAccessMembers.trim()) throw new Error("--grant-access-members needs 1 to 100 member references.");
          const grantAccessMemberRefs = options.grantAccessMembers.split(",").map(value => value.trim()).filter(Boolean);
          if (!grantAccessMemberRefs.length || grantAccessMemberRefs.length > 100) throw new Error("--grant-access-members needs 1 to 100 member references.");
          if (new Set(grantAccessMemberRefs).size !== grantAccessMemberRefs.length) throw new Error("--grant-access-members cannot contain duplicate references.");
          args.grantAccessMemberRefs = grantAccessMemberRefs;
        }
        if (options.acknowledgeExternalProcessing === true) args.acknowledgeExternalProcessing = true;
        return { tool: "add_room_agent", args };
      }
      if (action === "remove") {
        onlyFlags(options, []); positionalCount(target, 2, "honmaru workspace room agent remove <room-id> <agent-id>");
        return { tool: "remove_room_agent", args: { conversationId: target[0], agentId: target[1] } };
      }
      throw new Error("Usage: honmaru workspace room agent add|remove <room-id> <agent-id>.");
    }
    case "room rename":
      onlyFlags(options, ["name"]); positionalCount(positional, 1, "honmaru workspace room rename <room-id> --name NAME");
      if (typeof options.name !== "string" || !options.name.trim()) throw new Error("--name is required.");
      if (options.name.trim().length > 120) throw new Error("--name must be at most 120 characters.");
      return { tool: "rename_room", args: { conversationId: positional[0], name: options.name.trim() } };
    case "room get":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace room get <room-id>");
      return { tool: "get_room_settings", args: { conversationId: positional[0] } };
    case "room visibility": {
      const [action, ...target] = positional;
      if (action !== "set") throw new Error("Usage: honmaru workspace room visibility set <room-id> --scope public|private --version N.");
      onlyFlags(options, ["scope", "version"]); positionalCount(target, 1, "honmaru workspace room visibility set <room-id> --scope public|private --version N");
      if (!["public", "private"].includes(options.scope)) throw new Error("--scope must be public or private.");
      const version = integerOption(options, "version", { min: 1, required: true });
      return { tool: "set_room_privacy", args: { conversationId: target[0], scope: options.scope, version } };
    }
    case "room update": {
      onlyFlags(options, ["name", "mentionedOnly", "mainAgent", "iconColor"]); positionalCount(positional, 1, "honmaru workspace room update <room-id> [--name NAME] [--mentioned-only true|false] [--main-agent ID|auto] [--icon-color COLOR]");
      const args = { conversationId: positional[0] };
      if (options.name !== undefined) {
        if (!options.name.trim()) throw new Error("--name cannot be empty.");
        args.name = options.name.trim();
      }
      if (options.mentionedOnly !== undefined) {
        if (!["true", "false"].includes(options.mentionedOnly)) throw new Error("--mentioned-only must be true or false.");
        args.mentionedOnly = options.mentionedOnly === "true";
      }
      if (options.mainAgent !== undefined) args.defaultAgentId = options.mainAgent === "auto" ? null : options.mainAgent;
      if (options.iconColor !== undefined) {
        const colors = ["rose", "orange", "yellow", "green", "teal", "cyan", "blue", "indigo", "purple", "pink", "olive", "red", "gray", "lake"];
        if (!colors.includes(options.iconColor)) throw new Error(`--icon-color must be one of ${colors.join(", ")}.`);
        args.color = options.iconColor === "cyan" ? "lake" : options.iconColor;
      }
      if (Object.keys(args).length === 1) throw new Error("Provide at least one Room setting to update.");
      return { tool: "update_room_settings", args };
    }
    case "room guidelines": {
      const [action, ...target] = positional;
      if (action === "get") {
        onlyFlags(options, []); positionalCount(target, 1, "honmaru workspace room guidelines get <room-id>");
        return { tool: "get_room_guidelines", args: { conversationId: target[0] } };
      }
      if (action === "set") {
        onlyFlags(options, ["body", "version"]); positionalCount(target, 1, "honmaru workspace room guidelines set <room-id> --body TEXT --version N");
        if (typeof options.body !== "string") throw new Error("--body is required (use an empty quoted string to clear the guidelines).");
        if (options.body.length > 4096) throw new Error("--body must be at most 4096 characters.");
        const version = integerOption(options, "version", { min: 0, required: true });
        return { tool: "update_room_guidelines", args: { conversationId: target[0], body: options.body, version } };
      }
      throw new Error("Usage: honmaru workspace room guidelines get|set.");
    }
    case "room archive":
    case "room unarchive":
      onlyFlags(options, []); positionalCount(positional, 1, `honmaru workspace room ${operation} <room-id>`);
      return { tool: operation === "archive" ? "archive_room" : "unarchive_room", args: { conversationId: positional[0] } };
    case "room create": {
      onlyFlags(options, ["name", "scope", "requestId", "members"]); positionalCount(positional, 0, "honmaru workspace room create --name NAME --scope public|private --request-id ID [--members REF,REF]");
      if (!options.name?.trim()) throw new Error("--name is required.");
      if (!["public", "private"].includes(options.scope)) throw new Error("--scope must be public or private.");
      if (typeof options.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(options.requestId)) throw new Error("--request-id must be 8 to 100 letters, numbers, underscores or hyphens; reuse it only for the identical retry.");
      const memberRefs = options.members === undefined ? [] : [...new Set(options.members.split(",").map(value => value.trim()).filter(Boolean))];
      if (memberRefs.length > 200) throw new Error("--members accepts at most 200 member references.");
      return { tool: "create_conversation", args: { type: "channel", name: options.name, private: options.scope === "private", memberRefs, requestId: options.requestId } };
    }
    case "room read": {
      onlyFlags(options, ["limit", "cursor"]); positionalCount(positional, 1, "honmaru workspace room read <room-id> [--limit N] [--cursor CURSOR]");
      const args = { conversationId: positional[0] };
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      if (limit !== undefined) args.limit = limit;
      if (options.cursor !== undefined) args.cursor = options.cursor;
      return { tool: "read_channel", args };
    }
    case "message search": {
      onlyFlags(options, ["limit", "cursor"]); positionalCount(positional, 1, "honmaru workspace message search <query> [--limit N] [--cursor CURSOR]");
      const args = { query: positional[0] };
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      if (limit !== undefined) args.limit = limit;
      if (options.cursor !== undefined) args.cursor = options.cursor;
      return { tool: "search_messages", args };
    }
    case "message get":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace message get <message-id>");
      return { tool: "get_message", args: { messageId: positional[0] } };
    case "message edit": {
      onlyFlags(options, ["body", "version", "acknowledgeDlp"]); positionalCount(positional, 2, "honmaru workspace message edit <room-id> <message-id> --body TEXT --version N [--acknowledge-dlp]");
      if (typeof options.body !== "string") throw new Error("--body is required.");
      const expectedContentVersion = integerOption(options, "version", { min: 0, required: true });
      return { tool: "edit_message", args: { conversationId: positional[0], messageId: positional[1], expectedContentVersion, body: options.body, acknowledgeDlp: options.acknowledgeDlp === true } };
    }
    case "message delete": {
      onlyFlags(options, ["version", "withReplies"]); positionalCount(positional, 2, "honmaru workspace message delete <room-id> <message-id> --version N [--with-replies]");
      const expectedContentVersion = integerOption(options, "version", { min: 0, required: true });
      return { tool: "delete_message", args: { conversationId: positional[0], messageId: positional[1], expectedContentVersion, withThread: options.withReplies === true } };
    }
    case "message forward": {
      onlyFlags(options, ["to", "requestId", "comment"]); positionalCount(positional, 1, "honmaru workspace message forward <message-id> --to CONVERSATION --request-id ID [--comment TEXT]");
      if (typeof options.to !== "string" || !options.to.trim()) throw new Error("--to is required.");
      if (typeof options.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(options.requestId)) throw new Error("--request-id must be 8 to 100 letters, numbers, underscores or hyphens; reuse it only for the identical retry.");
      if (options.comment !== undefined && (typeof options.comment !== "string" || options.comment.length > 1500)) throw new Error("--comment must be at most 1500 characters.");
      return { tool: "forward_message", args: { messageId: positional[0], destinationConversationId: options.to, requestId: options.requestId, comment: options.comment || "" } };
    }
    case "message send": {
      onlyFlags(options, ["room", "text", "requestId", "thread", "replyTo", "fileIds"]); positionalCount(positional, 0, "honmaru workspace message send --room ROOM --text TEXT --request-id ID [--thread ROOT] [--reply-to MESSAGE]");
      for (const key of ["room", "text"]) if (typeof options[key] !== "string" || !options[key].trim()) throw new Error(`--${key} is required.`);
      if (typeof options.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(options.requestId)) throw new Error("--request-id must be 8 to 100 letters, numbers, underscores or hyphens; reuse it only for the identical retry.");
      const args = { conversationId: options.room, body: options.text, requestId: options.requestId };
      if (options.thread !== undefined) args.threadId = options.thread;
      if (options.replyTo !== undefined) args.replyToMessageId = options.replyTo;
      if (options.fileIds !== undefined) args.fileIds = [...new Set(options.fileIds.split(",").map(value => value.trim()).filter(Boolean))];
      if (args.fileIds?.length > 10) throw new Error("--file-ids accepts at most 10 file IDs.");
      return { tool: "send_message", args };
    }
    case "thread get": {
      onlyFlags(options, ["limit", "cursor"]); positionalCount(positional, 2, "honmaru workspace thread get <room-id> <root-id> [--limit N] [--cursor CURSOR]");
      const args = { conversationId: positional[0], threadId: positional[1] };
      const limit = integerOption(options, "limit", { min: 1, max: 50 });
      if (limit !== undefined) args.limit = limit;
      if (options.cursor !== undefined) args.cursor = options.cursor;
      return { tool: "read_thread", args };
    }
    case "thread create": {
      onlyFlags(options, ["text", "requestId", "fileIds"]); positionalCount(positional, 1, "honmaru workspace thread create <room-id> --text TEXT --request-id ID [--file-ids ID,...]");
      if (typeof options.text !== "string" || !options.text.trim()) throw new Error("--text is required.");
      if (typeof options.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(options.requestId)) throw new Error("--request-id must be 8 to 100 letters, numbers, underscores or hyphens; reuse it only for the identical retry.");
      const args = { conversationId: positional[0], body: options.text, requestId: options.requestId };
      if (options.fileIds !== undefined) args.fileIds = [...new Set(options.fileIds.split(",").map(value => value.trim()).filter(Boolean))];
      if (args.fileIds?.length > 10) throw new Error("--file-ids accepts at most 10 file IDs.");
      return { tool: "send_message", args };
    }
    case "thread msg": {
      onlyFlags(options, ["text", "requestId", "replyTo", "fileIds"]); positionalCount(positional, 2, "honmaru workspace thread msg <room-id> <root-id> --text TEXT --request-id ID [--reply-to MESSAGE]");
      if (typeof options.text !== "string" || !options.text.trim()) throw new Error("--text is required.");
      if (typeof options.requestId !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(options.requestId)) throw new Error("--request-id must be 8 to 100 letters, numbers, underscores or hyphens; reuse it only for the identical retry.");
      const args = { conversationId: positional[0], threadId: positional[1], body: options.text, requestId: options.requestId };
      if (options.replyTo !== undefined) args.replyToMessageId = options.replyTo;
      if (options.fileIds !== undefined) args.fileIds = [...new Set(options.fileIds.split(",").map(value => value.trim()).filter(Boolean))];
      if (args.fileIds?.length > 10) throw new Error("--file-ids accepts at most 10 file IDs.");
      return { tool: "send_message", args };
    }
    case "thread rename": {
      onlyFlags(options, ["title", "version"]); positionalCount(positional, 2, "honmaru workspace thread rename <room-id> <root-id> --title TITLE --version N");
      if (typeof options.title !== "string" || !options.title.trim()) throw new Error("--title is required.");
      const version = integerOption(options, "version", { min: 0, max: 2147483647 });
      if (version === undefined) throw new Error("--version is required; use 0 for a thread without a custom title.");
      return { tool: "rename_thread", args: { conversationId: positional[0], threadId: positional[1], title: options.title.trim(), version } };
    }
    case "thread mute":
    case "thread unmute":
    case "thread pin":
    case "thread unpin": {
      onlyFlags(options, []); positionalCount(positional, 2, `honmaru workspace thread ${operation} <room-id> <root-id>`);
      if (operation === "mute" || operation === "unmute") return { tool: "set_thread_muted", args: { conversationId: positional[0], threadId: positional[1], muted: operation === "mute" } };
      return { tool: "set_thread_pin", args: { conversationId: positional[0], threadId: positional[1], pinned: operation === "pin" } };
    }
    case "reaction get":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace reaction get <message-id>");
      return { tool: "get_reactions", args: { messageId: positional[0] } };
    case "reaction add":
    case "reaction remove":
      onlyFlags(options, ["emoji"]); positionalCount(positional, 1, `honmaru workspace reaction ${operation} <message-id> --emoji EMOJI`);
      if (typeof options.emoji !== "string" || !options.emoji.trim()) throw new Error("--emoji is required.");
      return { tool: operation === "add" ? "add_reaction" : "remove_reaction", args: { messageId: positional[0], emoji: options.emoji } };
    case "skill list": {
      onlyFlags(options, ["owner", "publishedOnly"]); positionalCount(positional, 0, "honmaru workspace skill list [--owner USER_ID] [--published-only]");
      const args = {};
      if (options.owner !== undefined) args.ownerId = options.owner;
      if (options.publishedOnly) args.publishedOnly = true;
      return { tool: "list_skills", args };
    }
    case "skill get":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace skill get <skill-id>");
      return { tool: "get_skill", args: { skillId: positional[0] } };
    case "skill create": {
      onlyFlags(options, ["from", "visibility"]); positionalCount(positional, 0, "honmaru workspace skill create --from <SKILL.md|directory> [--visibility private|workspace]");
      if (!options.from) throw new Error("--from is required.");
      if (options.visibility !== undefined && !["private", "workspace"].includes(options.visibility)) throw new Error("--visibility must be private or workspace.");
      return { tool: "create_skill", args: { ...(await readSkillSource(options.from)), visibility: options.visibility || "private" } };
    }
    case "skill update": {
      onlyFlags(options, ["from", "expectedUpdatedAt"]); positionalCount(positional, 1, "honmaru workspace skill update <skill-id> --from <SKILL.md|directory> --expected-updated-at ISO");
      if (!options.from) throw new Error("--from is required.");
      if (!options.expectedUpdatedAt?.trim()) throw new Error("--expected-updated-at is required; read the Skill first and use its updatedAt value.");
      return { tool: "update_skill", args: { skillId: positional[0], expectedUpdatedAt: options.expectedUpdatedAt, ...(await readSkillSource(options.from)) } };
    }
    case "skill shares": {
      const [action, ...target] = positional;
      if (action === "list") {
        onlyFlags(options, []); positionalCount(target, 1, "honmaru workspace skill shares list <skill-id>");
        return { tool: "list_skill_shares", args: { skillId: target[0] } };
      }
      if (action === "revoke") {
        onlyFlags(options, ["confirm"]); positionalCount(target, 2, "honmaru workspace skill shares revoke <skill-id> <share-id> --confirm");
        if (!options.confirm) throw new Error("--confirm is required after reviewing the link with skill shares list.");
        return { tool: "revoke_skill_share", args: { skillId: target[0], shareId: target[1], confirm: true } };
      }
      throw new Error("Usage: honmaru workspace skill shares list|revoke.");
    }
    case "skill publish":
    case "skill unpublish": {
      const published = operation === "publish";
      onlyFlags(options, ["version", ...(published ? ["confirm"] : [])]); positionalCount(positional, 1, `honmaru workspace skill ${operation} <skill-id> --version N${published ? " --confirm" : ""}`);
      const version = integerOption(options, "version", { min: 0, max: 2147483647, required: true });
      if (published && !options.confirm) throw new Error("--confirm is required after confirming the whole Workspace may read this Skill.");
      return { tool: "set_skill_visibility", args: { skillId: positional[0], visibility: published ? "workspace" : "private", version, ...(published ? { confirmWorkspaceAccess: true } : {}) } };
    }
    case "skill installed":
    case "skill shareable": {
      onlyFlags(options, ["agent"]); positionalCount(positional, 0, `honmaru workspace skill ${operation} --agent AGENT_ID`);
      if (!options.agent?.trim()) throw new Error("--agent is required.");
      return { tool: operation === "installed" ? "list_agent_skills" : "list_shareable_skills", args: { agentId: options.agent } };
    }
    case "skill install":
    case "skill uninstall": {
      onlyFlags(options, ["agent"]); positionalCount(positional, 1, `honmaru workspace skill ${operation} <skill-id> --agent AGENT_ID`);
      if (!options.agent?.trim()) throw new Error("--agent is required.");
      return { tool: operation === "install" ? "assign_skill_to_agent" : "remove_skill_from_agent", args: { agentId: options.agent.trim(), skillId: positional[0] } };
    }
    case "skill share": {
      onlyFlags(options, ["toAgent", "confirm"]); positionalCount(positional, 1, "honmaru workspace skill share <skill-id,...> --to-agent <agent-id,...> --confirm");
      if (!options.confirm) throw new Error("--confirm is required after reviewing the exact Skill and Agent IDs.");
      if (typeof options.toAgent !== "string" || !options.toAgent.trim()) throw new Error("--to-agent is required.");
      const skillIds = positional[0].split(",").map(value => value.trim()).filter(Boolean);
      const agentIds = options.toAgent.split(",").map(value => value.trim()).filter(Boolean);
      if (skillIds.length < 1 || skillIds.length > 5 || agentIds.length < 1 || agentIds.length > 5) throw new Error("Choose one to five Skill IDs and one to five Agent IDs.");
      if (new Set(skillIds).size !== skillIds.length || new Set(agentIds).size !== agentIds.length) throw new Error("Skill and Agent ID lists cannot contain duplicates.");
      return { tool: "share_skills_with_agents", args: { skillIds, agentIds, confirm: true } };
    }
    case "skill agent": {
      const [action, ...target] = positional;
      if (action === "list") {
        onlyFlags(options, []); positionalCount(target, 1, "honmaru workspace skill agent list <agent-id>");
        return { tool: "list_agent_skills", args: { agentId: target[0] } };
      }
      if (action === "add" || action === "remove") {
        onlyFlags(options, []); positionalCount(target, 2, `honmaru workspace skill agent ${action} <agent-id> <skill-id>`);
        return { tool: action === "add" ? "assign_skill_to_agent" : "remove_skill_from_agent", args: { agentId: target[0], skillId: target[1] } };
      }
      throw new Error("Usage: honmaru workspace skill agent list|add|remove.");
    }
    case "app list":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace app list");
      return { tool: "list_apps", args: {} };
    case "app read":
    case "app show":
      onlyFlags(options, []); positionalCount(positional, 1, `honmaru workspace app ${operation} <app-id>`);
      return { tool: "read_app", args: { appId: positional[0] } };
    case "app action": {
      const [action, ...target] = positional;
      if (action === "list") {
        onlyFlags(options, ["appId"]);
        if (target.length > 1 || (target.length && options.appId)) throw new Error("Usage: honmaru workspace app action list [<app-id>]");
        const appId = target[0] ?? options.appId;
        return { tool: "list_app_actions", args: appId ? { appId } : {} };
      }
      if (action === "run") {
        onlyFlags(options, ["version", "gatewayId", "requestId", "input"]); positionalCount(target, 2, "honmaru workspace app action run <app-id> <name> --version N --gateway-id NODE --request-id ID --input JSON");
        const version = integerOption(options, "version", { min: 1, required: true });
        if (!options.gatewayId?.trim()) throw new Error("--gateway-id is required.");
        if (!options.requestId || !/^[\w-]{1,80}$/.test(options.requestId)) throw new Error("--request-id must be 1 to 80 letters, numbers, underscores or hyphens; reuse it only when retrying the same request.");
        if (options.input === undefined) throw new Error("--input is required and must be valid JSON (use null when there is no input).");
        return { tool: "run_app_action", args: { appId: target[0], name: target[1], version, gatewayId: options.gatewayId, requestId: options.requestId, input: jsonValueOption(options, "input") } };
      }
      if (action === "read") {
        onlyFlags(options, []); positionalCount(target, 2, "honmaru workspace app action read <app-id> <job-id>");
        return { tool: "get_app_execution", args: { appId: target[0], jobId: target[1] } };
      }
      throw new Error("Usage: honmaru workspace app action list|run|read.");
    }
    case "table list":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace table list");
      return { tool: "list_tables", args: {} };
    case "row list": {
      onlyFlags(options, ["query", "where", "sort", "limit", "offset"]); positionalCount(positional, 1, "honmaru workspace row list <table-id> [options]");
      const args = { tableId: positional[0] };
      if (options.query !== undefined) args.q = options.query;
      if (options.where !== undefined) args.where = objectOption(options, "where");
      if (options.sort !== undefined) args.sort = options.sort;
      const limit = integerOption(options, "limit", { min: 1, max: 500 });
      const offset = integerOption(options, "offset", { min: 0, max: 5000 });
      if (limit !== undefined) args.limit = limit;
      if (offset !== undefined) args.offset = offset;
      return { tool: "query_rows", args };
    }
    case "row create":
    case "row add": {
      onlyFlags(options, ["values"]); positionalCount(positional, 1, `honmaru workspace row ${operation} <table-id> --values JSON`);
      if (options.values === undefined) throw new Error("--values is required.");
      return { tool: "add_row", args: { tableId: positional[0], values: objectOption(options, "values") } };
    }
    case "row update": {
      onlyFlags(options, ["values", "expectedUpdatedAt"]); positionalCount(positional, 2, "honmaru workspace row update <table-id> <row-id> --values JSON [--expected-updated-at ISO]");
      if (options.values === undefined) throw new Error("--values is required.");
      const args = { tableId: positional[0], rowId: positional[1], values: objectOption(options, "values") };
      if (options.expectedUpdatedAt !== undefined) args.expectedUpdatedAt = options.expectedUpdatedAt;
      return { tool: "update_row", args };
    }
    case "workflow list":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace workflow list");
      return { tool: "list_workflows", args: {} };
    case "workflow show":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace workflow show <workflow-id>");
      return { tool: "get_workflow", args: { workflowId: positional[0] } };
    case "workflow create": {
      onlyFlags(options, ["name", "trigger", "steps", "draft"]); positionalCount(positional, 0, "honmaru workspace workflow create --name NAME --trigger JSON --steps JSON --draft");
      if (options.draft !== true) throw new Error("--draft is required; new workflows are created paused and never run automatically.");
      if (typeof options.name !== "string" || !options.name.trim() || options.name.trim().length > 80) throw new Error("--name is required and must be at most 80 characters.");
      const trigger = objectOption(options, "trigger");
      const steps = jsonValueOption(options, "steps");
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12 || steps.some(step => !step || typeof step !== "object" || Array.isArray(step))) throw new Error("--steps must be a JSON array of 1 to 12 step objects.");
      return { tool: "create_workflow", args: { name: options.name.trim(), trigger, steps } };
    }
    case "workflow update": {
      onlyFlags(options, ["expectedUpdatedAt", "name", "trigger", "steps"]); positionalCount(positional, 1, "honmaru workspace workflow update <workflow-id> --expected-updated-at ISO [--name NAME] [--trigger JSON] [--steps JSON]");
      if (!options.expectedUpdatedAt || !Number.isFinite(Date.parse(options.expectedUpdatedAt))) throw new Error("--expected-updated-at must be a valid timestamp from a freshly loaded workflow.");
      const args = { workflowId: positional[0], expectedUpdatedAt: options.expectedUpdatedAt };
      if (options.name !== undefined) {
        if (!options.name.trim() || options.name.trim().length > 80) throw new Error("--name must be 1 to 80 characters.");
        args.name = options.name.trim();
      }
      if (options.trigger !== undefined) args.trigger = objectOption(options, "trigger");
      if (options.steps !== undefined) {
        const steps = jsonValueOption(options, "steps");
        if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12 || steps.some(step => !step || typeof step !== "object" || Array.isArray(step))) throw new Error("--steps must be a JSON array of 1 to 12 step objects.");
        args.steps = steps;
      }
      if (Object.keys(args).length === 2) throw new Error("Provide at least one of --name, --trigger, or --steps.");
      return { tool: "update_workflow", args };
    }
    case "workflow pause":
      onlyFlags(options, ["expectedUpdatedAt"]); positionalCount(positional, 1, "honmaru workspace workflow pause <workflow-id> --expected-updated-at ISO");
      if (!options.expectedUpdatedAt || !Number.isFinite(Date.parse(options.expectedUpdatedAt))) throw new Error("--expected-updated-at must be a valid timestamp from a freshly loaded workflow.");
      return { tool: "pause_workflow", args: { workflowId: positional[0], expectedUpdatedAt: options.expectedUpdatedAt } };
    case "workflow run": {
      onlyFlags(options, ["text"]); positionalCount(positional, 1, "honmaru workspace workflow run <workflow-id> [--text TEXT]");
      const args = { workflowId: positional[0] };
      if (options.text !== undefined) args.text = options.text;
      return { tool: "run_workflow", args };
    }
    case "workflow runs": {
      onlyFlags(options, ["limit"]); positionalCount(positional, 1, "honmaru workspace workflow runs <workflow-id> [--limit N]");
      const limit = integerOption(options, "limit", { min: 1, max: 200 });
      return { tool: "list_workflow_runs", args: { workflowId: positional[0], ...(limit ? { limit } : {}) } };
    }
    case "workflow run-detail":
      onlyFlags(options, []); positionalCount(positional, 2, "honmaru workspace workflow run-detail <workflow-id> <run-id>");
      return { tool: "get_workflow_run", args: { workflowId: positional[0], runId: positional[1] } };
    case "workflow cancel":
      onlyFlags(options, ["expectedStartedAt"]); positionalCount(positional, 2, "honmaru workspace workflow cancel <workflow-id> <run-id> --expected-started-at ISO");
      if (!options.expectedStartedAt || !Number.isFinite(Date.parse(options.expectedStartedAt))) throw new Error("--expected-started-at must be a valid ISO timestamp from a freshly loaded run.");
      return { tool: "cancel_workflow_run", args: { workflowId: positional[0], runId: positional[1], expectedStartedAt: options.expectedStartedAt } };
    case "workflow revisions": {
      onlyFlags(options, ["before"]); positionalCount(positional, 1, "honmaru workspace workflow revisions <workflow-id> [--before N]");
      const before = integerOption(options, "before", { min: 1 });
      return { tool: "list_workflow_revisions", args: { workflowId: positional[0], ...(before !== undefined ? { before } : {}) } };
    }
    case "workflow restore": {
      onlyFlags(options, ["revision", "expectedUpdatedAt", "confirmAutoPaused"]); positionalCount(positional, 1, "honmaru workspace workflow restore <workflow-id> --revision N --expected-updated-at ISO [--confirm-auto-paused]");
      const revision = integerOption(options, "revision", { min: 1, required: true });
      if (!options.expectedUpdatedAt || !Number.isFinite(Date.parse(options.expectedUpdatedAt))) throw new Error("--expected-updated-at must be a valid ISO timestamp from a freshly loaded workflow.");
      return { tool: "restore_workflow_revision", args: { workflowId: positional[0], revision, expectedUpdatedAt: options.expectedUpdatedAt, ...(options.confirmAutoPaused ? { confirmAutoPaused: true } : {}) } };
    }
    case "workflow resume":
      onlyFlags(options, ["generation"]); positionalCount(positional, 1, "honmaru workspace workflow resume <workflow-id> --generation TOKEN");
      if (!options.generation?.trim()) throw new Error("--generation from a freshly loaded workflow is required.");
      return { tool: "resume_workflow_safety", args: { workflowId: positional[0], generation: options.generation } };
    case "workflow recover":
      onlyFlags(options, ["expectedStartedAt", "confirmNoReplay"]); positionalCount(positional, 2, "honmaru workspace workflow recover <workflow-id> <run-id> --expected-started-at ISO --confirm-no-replay");
      if (!options.expectedStartedAt || !Number.isFinite(Date.parse(options.expectedStartedAt))) throw new Error("--expected-started-at must be a valid ISO timestamp from a freshly loaded run.");
      if (options.confirmNoReplay !== true) throw new Error("--confirm-no-replay is required; the uncertain step will not be retried.");
      return { tool: "recover_stalled_workflow_run", args: { workflowId: positional[0], runId: positional[1], expectedStartedAt: options.expectedStartedAt, confirmNoReplay: true } };
    case "workflow held-events": {
      onlyFlags(options, ["offset"]); positionalCount(positional, 1, "honmaru workspace workflow held-events <workflow-id> [--offset N]");
      const offset = integerOption(options, "offset", { min: 0, max: 975 });
      if (offset !== undefined && offset % 25 !== 0) throw new Error("--offset must be a multiple of 25 from 0 to 975.");
      return { tool: "list_held_workflow_events", args: { workflowId: positional[0], ...(offset !== undefined ? { offset } : {}) } };
    }
    case "workflow held-event":
      onlyFlags(options, []); positionalCount(positional, 2, "honmaru workspace workflow held-event <workflow-id> <event-id>");
      return { tool: "get_held_workflow_event", args: { workflowId: positional[0], eventId: positional[1] } };
    case "workflow discard-held":
    case "workflow replay-held": {
      onlyFlags(options, ["eventIds"]); positionalCount(positional, 1, `honmaru workspace workflow ${operation} <workflow-id> --event-ids ID,ID`);
      if (!options.eventIds?.trim()) throw new Error("--event-ids is required.");
      const eventIds = options.eventIds.split(",").map(value => value.trim()).filter(Boolean);
      const maximum = operation === "replay-held" ? 100 : 1000;
      if (!eventIds.length || eventIds.length > maximum || new Set(eventIds).size !== eventIds.length) throw new Error(`--event-ids needs 1 to ${maximum} distinct event IDs.`);
      return { tool: operation === "discard-held" ? "discard_held_workflow_events" : "replay_held_workflow_events", args: { workflowId: positional[0], eventIds } };
    }
    case "workflow webhook-rotate":
    case "workflow webhook-revoke": {
      onlyFlags(options, ["expectedSecret", "expectedSecretEnv", "expectedUpdatedAt"]); positionalCount(positional, 1, `honmaru workspace workflow ${operation} <workflow-id> --expected-updated-at ISO [--expected-secret-env ENV_NAME]`);
      if (!options.expectedUpdatedAt || !Number.isFinite(Date.parse(options.expectedUpdatedAt))) throw new Error("A valid --expected-updated-at from workflow show is required.");
      if (options.expectedSecret !== undefined && options.expectedSecretEnv !== undefined) throw new Error("Use only one of --expected-secret none and --expected-secret-env.");
      // The server keeps only a digest of the secret, so workflow show cannot
      // print it. --expected-updated-at is the conflict check; a secret the
      // caller still holds (from creation or the last rotation) is optional.
      let expectedSecret;
      if (options.expectedSecretEnv !== undefined) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.expectedSecretEnv)) throw new Error("--expected-secret-env must be an environment variable name.");
        expectedSecret = env[options.expectedSecretEnv];
        if (typeof expectedSecret !== "string" || !/^[0-9a-f]{48}$/.test(expectedSecret)) throw new Error("The named environment variable must contain the 48-character webhook secret you received when the webhook was created or last rotated.");
      } else if (options.expectedSecret === "none") expectedSecret = null;
      else if (options.expectedSecret !== undefined) throw new Error("Pass a secret you hold with --expected-secret-env NAME (keeps it out of shell history), or omit it; --expected-updated-at is enough.");
      return { tool: operation === "webhook-rotate" ? "rotate_workflow_webhook" : "revoke_workflow_webhook", args: { workflowId: positional[0], ...(expectedSecret !== undefined ? { expectedSecret } : {}), expectedUpdatedAt: options.expectedUpdatedAt } };
    }
    case "followup list":
      onlyFlags(options, ["room"]); positionalCount(positional, 0, "honmaru workspace followup list [--room ROOM]");
      return { tool: "list_followups", args: options.room === undefined ? {} : { channel: options.room } };
    case "followup schedule": {
      onlyFlags(options, ["room", "instruction", "minutes"]); positionalCount(positional, 0, "honmaru workspace followup schedule --room ROOM --instruction TEXT --minutes N");
      for (const key of ["room", "instruction"]) if (!options[key]) throw new Error(`--${key} is required.`);
      const minutes = numberOption(options, "minutes", { min: 0.01, max: 525600, required: true });
      return { tool: "schedule_followup", args: { channel: options.room, instruction: options.instruction, minutes } };
    }
    case "file conversation": {
      const [action, ...target] = positional;
      if (!["get", "open"].includes(action)) throw new Error("Usage: honmaru workspace file conversation get|open <file-id>.");
      onlyFlags(options, []); positionalCount(target, 1, `honmaru workspace file conversation ${action} <file-id>`);
      return { tool: action === "get" ? "get_file_conversation" : "open_file_conversation", args: { fileId: target[0] } };
    }
    case "file list": {
      onlyFlags(options, ["scope", "query", "origin", "type", "createdBy", "since", "until", "directory", "directOnly", "includeDeleted", "order", "cursor", "limit"]);
      positionalCount(positional, 0, "honmaru workspace file list --scope ROOM|all [options]");
      if (!options.scope) throw new Error("--scope is required; use an accessible room key or all.");
      const args = { scope: options.scope };
      for (const key of ["query", "origin", "type", "since", "until", "directory", "order"]) if (options[key] !== undefined) args[key === "query" ? "query" : key] = options[key];
      if (options.createdBy !== undefined) args.createdBy = options.createdBy;
      if (options.directOnly !== undefined) args.directOnly = options.directOnly;
      if (options.includeDeleted !== undefined) args.includeDeleted = options.includeDeleted;
      if (options.cursor !== undefined) args.cursor = objectOption(options, "cursor");
      const limit = integerOption(options, "limit", { min: 1, max: 100 });
      if (limit !== undefined) args.limit = limit;
      return { tool: "list_workspace_files", args };
    }
    case "file read": {
      onlyFlags(options, ["version"]); positionalCount(positional, 1, "honmaru workspace file read <file-id> --version N");
      const version = integerOption(options, "version", { min: 1, required: true });
      return { tool: "read_file_text", args: { fileId: positional[0], version } };
    }
    case "file versions": {
      onlyFlags(options, ["before", "limit"]); positionalCount(positional, 1, "honmaru workspace file versions <file-id> [--before N] [--limit N]");
      const args = { fileId: positional[0] };
      const before = integerOption(options, "before", { min: 1 });
      const limit = integerOption(options, "limit", { min: 1, max: 100 });
      if (before !== undefined) args.before = before;
      if (limit !== undefined) args.limit = limit;
      return { tool: "list_file_versions", args };
    }
    case "file create": {
      onlyFlags(options, ["scope", "path", "requestId", "text", "contentType"]); positionalCount(positional, 0, "honmaru workspace file create --scope ROOM --path PATH --request-id file-UUID --text TEXT --content-type MIME");
      for (const key of ["scope", "path", "requestId", "text", "contentType"]) {
        if (typeof options[key] !== "string" || !options[key].trim()) throw new Error(`--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required.`);
      }
      if (!/^file-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(options.requestId)) throw new Error("--request-id must be file- followed by a UUID; reuse it only for the identical retry.");
      const contentTypes = ["text/plain", "text/markdown", "text/csv", "text/html", "application/json", "application/xml", "application/yaml", "application/javascript"];
      if (!contentTypes.includes(options.contentType)) throw new Error(`--content-type must be one of: ${contentTypes.join(", ")}.`);
      return { tool: "create_file_text", args: { scope: options.scope, path: options.path, requestId: options.requestId, text: options.text, contentType: options.contentType } };
    }
    case "file update": {
      onlyFlags(options, ["expectedVersion", "text"]); positionalCount(positional, 1, "honmaru workspace file update <file-id> --expected-version N --text TEXT");
      if (options.text === undefined || options.text.length === 0) throw new Error("--text is required.");
      const expectedVersion = integerOption(options, "expectedVersion", { min: 1, required: true });
      return { tool: "update_file_text", args: { fileId: positional[0], expectedVersion, text: options.text } };
    }
    case "file delete": {
      onlyFlags(options, ["expectedVersion"]); positionalCount(positional, 1, "honmaru workspace file delete <file-id> --expected-version N");
      const expectedVersion = integerOption(options, "expectedVersion", { min: 1, required: true });
      return { tool: "delete_file", args: { fileId: positional[0], expectedVersion } };
    }
    case "file revert": {
      onlyFlags(options, ["expectedVersion", "version"]); positionalCount(positional, 1, "honmaru workspace file revert <file-id> --version N --expected-version N");
      const expectedVersion = integerOption(options, "expectedVersion", { min: 1, required: true });
      const version = integerOption(options, "version", { min: 1, required: true });
      if (version > expectedVersion) throw new Error("--version must not be newer than --expected-version.");
      return { tool: "restore_file_version", args: { fileId: positional[0], version, expectedVersion } };
    }
    case "file share": {
      const [shareAction, ...target] = positional;
      if (shareAction === "request") {
        onlyFlags(options, ["version", "requestId", "expiresIn", "allowDownload"]);
        positionalCount(target, 1, "honmaru workspace file share request <file-id> --version N --request-id share-UUID [--expires-in 86400|604800|2592000] [--allow-download]");
        const version = integerOption(options, "version", { min: 1, required: true });
        if (typeof options.requestId !== "string" || !/^share-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(options.requestId)) throw new Error("--request-id must be share- followed by a UUID; reuse it only for the identical retry.");
        const expiresIn = integerOption(options, "expiresIn", { min: 86400, max: 2592000 }) ?? 604800;
        if (![86400, 604800, 2592000].includes(expiresIn)) throw new Error("--expires-in must be 86400, 604800, or 2592000 seconds.");
        return { tool: "request_public_file_share", args: { fileId: target[0], version, requestKey: options.requestId, expiresIn, allowDownload: Boolean(options.allowDownload) } };
      }
      if (shareAction === "requests") {
        onlyFlags(options, ["fileId"]); positionalCount(target, 0, "honmaru workspace file share requests [--file-id FILE_ID]");
        return { tool: "list_file_share_requests", args: options.fileId ? { fileId: options.fileId } : {} };
      }
      throw new Error("Usage: honmaru workspace file share request|requests.");
    }
    case "folders list": {
      onlyFlags(options, ["scope", "directory", "origin", "cursor", "limit", "includeDeleted"]); positionalCount(positional, 0, "honmaru workspace folders list --scope ROOM [options]");
      if (!options.scope || options.scope === "all") throw new Error("--scope is required; choose one accessible Room (folder listing does not support all).");
      if (options.origin !== undefined && !["human", "agent", "unknown"].includes(options.origin)) throw new Error("--origin must be human, agent, or unknown.");
      const args = { scope: options.scope };
      for (const key of ["directory", "origin"]) if (options[key] !== undefined) args[key] = options[key];
      if (options.cursor !== undefined) args.cursor = options.cursor;
      if (options.includeDeleted !== undefined) args.includeDeleted = options.includeDeleted;
      const limit = integerOption(options, "limit", { min: 1, max: 100 });
      if (limit !== undefined) args.limit = limit;
      return { tool: "list_workspace_folders", args };
    }
    case "member list":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace member list");
      return { tool: "list_members", args: {} };
    case "playbook read":
      onlyFlags(options, []); positionalCount(positional, 0, "honmaru workspace playbook read");
      return { tool: "get_playbook", args: {} };
    case "decision pending": {
      onlyFlags(options, ["direction"]); positionalCount(positional, 0, "honmaru workspace decision pending [--direction mine|sent]");
      if (options.direction !== undefined && !["mine", "sent"].includes(options.direction)) throw new Error("--direction must be mine or sent.");
      return { tool: "list_pending", args: options.direction === undefined ? {} : { direction: options.direction } };
    }
    case "decision read":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace decision read <card-id>");
      return { tool: "get_decision", args: { cardId: positional[0] } };
    case "decision search": {
      onlyFlags(options, ["query"]);
      if (positional.length > 1 || (positional.length === 1 && options.query !== undefined)) throw new Error("Usage: honmaru workspace decision search <query>");
      const query = positional[0] ?? options.query;
      if (!query?.trim()) throw new Error("A search query is required.");
      return { tool: "search_decisions", args: { query } };
    }
    case "decision request": {
      onlyFlags(options, ["title", "to", "summary", "context", "priority", "type"]);
      positionalCount(positional, 0, "honmaru workspace decision request --title TEXT [options]");
      if (!options.title?.trim()) throw new Error("--title is required.");
      if (options.title.length > 120) throw new Error("--title must be 120 characters or fewer.");
      if (options.summary !== undefined && options.summary.length > 600) throw new Error("--summary must be 600 characters or fewer.");
      if (options.context !== undefined && options.context.length > 3000) throw new Error("--context must be 3000 characters or fewer.");
      if (options.priority !== undefined && !["low", "medium", "high", "urgent"].includes(options.priority)) throw new Error("--priority must be low, medium, high, or urgent.");
      if (options.type !== undefined && !["approval", "task", "delegation", "notification"].includes(options.type)) throw new Error("--type must be approval, task, delegation, or notification.");
      const args = { title: options.title };
      for (const key of ["to", "summary", "context", "priority", "type"]) if (options[key] !== undefined) args[key] = options[key];
      return { tool: "request_decision", args };
    }
    case "execution node":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace execution node list");
      if (positional[0] !== "list") throw new Error("Usage: honmaru workspace execution node list.");
      return { tool: "list_execution_nodes", args: {} };
    case "execution run": {
      onlyFlags(options, ["gatewayId", "requestId", "code", "input"]); positionalCount(positional, 0, "honmaru workspace execution run --gateway-id NODE --request-id ID --code JS --input JSON");
      if (!options.gatewayId?.trim()) throw new Error("--gateway-id is required.");
      if (!options.requestId || !/^[\w-]{1,80}$/.test(options.requestId)) throw new Error("--request-id must be 1 to 80 letters, numbers, underscores or hyphens; reuse it only when retrying the same request.");
      if (!options.code?.trim()) throw new Error("--code is required.");
      if (options.input === undefined) throw new Error("--input is required and must be valid JSON (use null when there is no input).");
      return { tool: "run_javascript", args: { gatewayId: options.gatewayId, requestId: options.requestId, code: options.code, input: jsonValueOption(options, "input") } };
    }
    case "execution read":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace execution read <job-id>");
      return { tool: "get_execution", args: { jobId: positional[0] } };
    case "execution cancel":
      onlyFlags(options, []); positionalCount(positional, 1, "honmaru workspace execution cancel <job-id>");
      return { tool: "cancel_execution", args: { jobId: positional[0] } };
    default:
      throw new Error(`Unknown workspace command: ${pair || "(missing)"}. Run honmaru workspace help.`);
  }
}

function formatWorkspaceResult(result, json, command = null) {
  const value = result?.structuredContent ?? result;
  if (json || !value || typeof value !== "object") return JSON.stringify(value, null, 2);
  if (command?.tool === "list_app_actions") {
    const actions = (value.apps || []).flatMap((app) => (app.actions || []).map((action) => `${app.id}\t${app.name}\t${action.name}\tv${action.publishedVersion}`));
    return actions.length ? actions.join("\n") : "No published app actions are available.";
  }
  if (Array.isArray(value.apps) && value.apps.some((app) => Array.isArray(app.actions))) return value.apps.length ? value.apps.flatMap((app) => app.actions.map((action) => `${app.id}\t${app.name}\t${action.name}\tv${action.publishedVersion}`)).join("\n") : "No published app actions are available.";
  if (Array.isArray(value.apps)) return value.apps.length ? value.apps.map((app) => `${app.id}\t${app.name}${app.tableId ? `\t${app.tableId}` : ""}`).join("\n") : "No apps are available.";
  if (Array.isArray(value.tables)) return value.tables.length ? value.tables.map((table) => `${table.id}\t${table.name}\t${(table.columns || []).map((column) => column.name).join(", ")}`).join("\n") : "No tables are available.";
  if (Array.isArray(value.rows)) return value.rows.length ? value.rows.map((row) => `${row.id}\t${JSON.stringify(row)}`).join("\n") : `No rows found (total ${value.total ?? 0}).`;
  if (Array.isArray(value.files)) return value.files.length ? value.files.map((file) => `${file.id}\t${file.path || file.name || "(unnamed)"}`).join("\n") : "No files found.";
  if (Array.isArray(value.folders)) return value.folders.length ? value.folders.map((folder) => `${folder.path || folder.name}`).join("\n") : "No folders found.";
  if (Array.isArray(value.versions)) return value.versions.length ? value.versions.map((version) => `v${version.version}${version.isCurrent ? "\tcurrent" : ""}${version.purged ? "\tpurged" : ""}\t${version.contentType || version.kind}\t${version.size ?? 0} bytes\t${version.createdAt || ""}`).join("\n") : "No file versions found.";
  if (command?.tool === "read_file_text" && typeof value.text === "string") return value.text;
  if (command?.tool === "create_file_text") return `Created file ${value.fileId} as version ${value.version}.`;
  if (command?.tool === "update_file_text") return `Saved file ${value.fileId} as version ${value.version}.`;
  if (command?.tool === "delete_file") return `Deleted file ${value.fileId} as version ${value.version}; its history can be restored.`;
  if (command?.tool === "restore_file_version") return `Restored file ${value.fileId} from version ${value.restoredFrom} as version ${value.version}.`;
  if (command?.tool === "join_public_room") return `${value.joined ? "Joined" : "Already in"} public Room ${value.conversationId}.`;
  if (command?.tool === "leave_public_room") return `Left public Room ${value.conversationId}.`;
  if (command?.tool === "rename_room") return `Renamed Room ${value.conversationId} to ${value.name}.`;
  if (command?.tool === "update_room_settings") return `Updated Room ${value.conversationId} settings (version ${value.settings?.version}).`;
  if (command?.tool === "get_room_settings") return JSON.stringify(value, null, 2);
  if (command?.tool === "get_skill") return value.skill
    ? `Skill ${value.skill.id} — ${value.skill.name}\nVisibility: ${value.skill.visibility}\nAccess version: ${value.skill.accessVersion}\nUpdated: ${value.skill.updatedAt}\n\n${value.skill.body}`
    : "No such Skill.";
  if (Array.isArray(value.skills) && command?.tool === "list_skills") return value.skills.length
    ? value.skills.map(skill => `${skill.id}\t${skill.name}${skill.visibility ? `\t${skill.visibility}` : ""}${skill.description ? `\t${skill.description}` : ""}`).join("\n")
    : "No Skills are available.";
  if (Array.isArray(value.skills) && ["list_agent_skills", "list_shareable_skills"].includes(command?.tool)) return value.skills.length
    ? value.skills.map(skill => `${skill.id}\t${skill.name}`).join("\n")
    : command?.tool === "list_shareable_skills" ? `No unassigned Skills are available to Agent ${value.agentId}.` : `No Skills are assigned to Agent ${value.agentId}.`;
  if (command?.tool === "create_skill") return `Created private Skill ${value.skill?.id} (${value.skill?.name}).`;
  if (command?.tool === "update_skill") return `Updated Skill ${value.skill?.id} (${value.skill?.name}) at ${value.skill?.updatedAt}.`;
  if (command?.tool === "list_skill_shares") return value.shares?.length ? value.shares.map(share => `${share.id}\t${share.revokedAt ? `revoked ${share.revokedAt}` : `expires ${share.expiresAt}`}`).join("\n") : "No Skill share links found.";
  if (command?.tool === "revoke_skill_share") return `Revoked Skill share link ${value.shareId}.`;
  if (command?.tool === "set_skill_visibility") return `${value.visibility === "workspace" ? "Published" : "Unpublished"} Skill ${value.skillId} (access version ${value.version}).`;
  if (command?.tool === "assign_skill_to_agent") return `Assigned Skill ${value.skillId} to Agent ${value.agentId}.`;
  if (command?.tool === "remove_skill_from_agent") return `Removed Skill ${value.skillId} from Agent ${value.agentId}.`;
  if (command?.tool === "share_skills_with_agents") {
    const summary = `${value.assigned?.length || 0} Skill-Agent assignment(s) installed${value.failed?.length ? `; ${value.failed.length} denied or unavailable` : ""}.`;
    const failures = (value.failed || []).map(item => `Failed Skill ${item.skillId} → Agent ${item.agentId}: ${item.message}`);
    return [summary, ...failures].join("\n");
  }
  if (command?.tool === "get_room_agent_access") return value.canGrantAccess
    ? value.missingAccessMembers?.length
      ? value.missingAccessMembers.map(member => `${member.memberRef}\t${member.name}`).join("\n")
      : "All current Room members already have access to this Agent."
    : "This Agent does not allow its owner or members to grant Room access.";
  if (command?.tool === "add_room_agent") return value.added
    ? `Added Agent ${value.agentId} to Room ${value.conversationId}${value.granted ? "; selected Room members were granted Agent access" : "; no member access grants were changed"}.`
    : `Agent ${value.agentId} is already assigned to Room ${value.conversationId}.`;
  if (command?.tool === "edit_message") return `Edited message ${value.message?.id} (version ${value.message?.contentVersion}).`;
  if (command?.tool === "delete_message") return `Deleted message ${value.message?.id}${value.deletedReplyIds?.length ? ` and ${value.deletedReplyIds.length} thread replies` : ""}.`;
  if (command?.tool === "forward_message") return `Forwarded message ${value.forwardedFrom?.messageId} as ${value.message?.id}${value.privateSource ? " (link only for a private source)" : ""}.`;
  if (command?.tool === "get_room_guidelines") return value.guidelines?.body || "";
  if (command?.tool === "update_room_guidelines") return `Updated Room ${value.conversationId} guidelines (version ${value.guidelines?.version}).`;
  if (command?.tool === "archive_room") return `Archived Room ${value.conversationId}.`;
  if (command?.tool === "unarchive_room") return `Restored Room ${value.conversationId}.`;
  if (Array.isArray(value.conversations)) return value.conversations.length ? value.conversations.map((conversation) => `${conversation.id}\t${conversation.type}\t${conversation.name || "(unnamed)"}${conversation.private ? "\tprivate" : ""}`).join("\n") : "No conversations found.";
  if (Array.isArray(value.rooms)) return value.rooms.length ? value.rooms.map((room) => room.archivedAt
    ? `${room.channel}\t${room.name || "(unnamed)"}${room.private ? "\tprivate" : ""}\tarchived ${room.archivedAt}`
    : `${room.channel}\t${room.name || "(unnamed)"}\t${room.joined ? "joined" : "not joined"}\t${room.memberCount} members`).join("\n") : `No Rooms found (total ${value.total ?? 0}).`;
  if (command?.tool === "create_conversation" && value.conversation) return `${value.created ? "Created" : "Reused"} ${value.conversation.type} ${value.conversation.id}${value.conversation.name ? ` (${value.conversation.name})` : ""}.`;
  if (command?.tool === "send_message" && value.message) return `Sent message ${value.message.id}${value.replayed ? " (idempotent retry)" : ""}.`;
  if (Array.isArray(value.members)) return value.members.length ? value.members.map((member) => `${member.name}${member.title ? `\t${member.title}` : ""}`).join("\n") : "No members found.";
  if (Array.isArray(value.gateways)) return value.gateways.length ? value.gateways.map((gateway) => `${gateway.id}\t${gateway.name}${gateway.lastSeenAt ? `\t${gateway.lastSeenAt}` : ""}`).join("\n") : "No execution nodes are registered.";
  if (value.job?.id && command?.tool === "run_app_action") return `App action ${value.job.id}: ${value.job.status}. Read the result with honmaru workspace app action read ${command.args.appId} ${value.job.id}.`;
  if (value.job?.id) return `Execution ${value.job.id}: ${value.job.status}. Read the result with honmaru workspace execution read ${value.job.id}.`;
  if (Array.isArray(value.rules)) return value.rules.length ? value.rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n") : "The playbook is empty.";
  if (Array.isArray(value.decisions)) return value.decisions.length ? value.decisions.map((decision) => `${decision.cardId}\t${decision.status}\t${decision.title}`).join("\n") : "No decisions found.";
  return JSON.stringify(value, null, 2);
}

function formatTools(tools) {
  if (!tools.length) return "No tools are available to this token. Check its scopes and the workspace mode.";
  return tools.map((tool) => {
    const title = tool.title ? ` — ${tool.title}` : "";
    const description = tool.description ? `\n  ${tool.description}` : "";
    return `${tool.name}${title}${description}`;
  }).join("\n");
}

export async function runCli(argv, { env = process.env, fetcher = fetch, stdout = process.stdout, stderr = process.stderr, gatewayRunner = runGatewayForeground, gatewayStatusReader = getGatewayStatus, gatewayInstaller = installGatewayService } = {}) {
  const writeOut = (value) => stdout.write(`${value}\n`);
  const writeError = (value) => stderr.write(`honmaru: ${value}\n`);
  const [root, action, ...rest] = argv;
  if (!root || root === "--help" || root === "-h" || root === "help") {
    writeOut(HELP.trimEnd());
    return 0;
  }
  if (root === "gateway") {
    const [gatewayAction, ...gatewayArgs] = argv.slice(1);
    if (!gatewayAction || gatewayAction === "help" || gatewayAction === "--help" || gatewayAction === "-h" || gatewayArgs.includes("--help") || gatewayArgs.includes("-h")) {
      writeOut(GATEWAY_HELP.trimEnd());
      return 0;
    }
    if (gatewayAction === "status") {
      const json = gatewayArgs.length === 1 && gatewayArgs[0] === "--json";
      if (gatewayArgs.length && !json) {
        writeError("Usage: honmaru gateway status [--json].");
        return 2;
      }
      try {
        writeOut(formatGatewayStatus(await gatewayStatusReader(), { json }));
        return 0;
      } catch (error) {
        writeError(error instanceof Error ? error.message : "Could not inspect the local gateway service.");
        return 1;
      }
    }
    if (["install", "repair", "upgrade"].includes(gatewayAction)) {
      const configIndex = gatewayArgs.indexOf("--config");
      const confirmed = gatewayArgs.includes("--confirm");
      const configPath = configIndex >= 0 ? gatewayArgs[configIndex + 1] : undefined;
      const validArgs = gatewayArgs.length === 3 && configIndex === 0 && typeof configPath === "string" && isAbsolute(configPath) && !/[\u0000-\u001f\u007f]/.test(configPath) && gatewayArgs[2] === "--confirm";
      if (!validArgs) {
        writeError(`Usage: honmaru gateway ${gatewayAction} --config /absolute/path/service.json --confirm.`);
        return 2;
      }
      try {
        return await gatewayInstaller({ configPath, confirmed, env });
      } catch (error) {
        writeError(error instanceof Error ? error.message : "The local gateway service could not be installed.");
        return 1;
      }
    }
    if (gatewayAction !== "run" || gatewayArgs.length) {
      writeError("Usage: honmaru gateway run [--help].");
      return 2;
    }
    try {
      return await gatewayRunner({ env });
    } catch (error) {
      writeError(error instanceof Error ? error.message : "The local gateway could not start.");
      return 1;
    }
  }
  if (root !== "workspace") {
    writeError(`Unknown command: ${root}. Run honmaru --help.`);
    return 2;
  }

  try {
    if (rest.includes("--help") || rest.includes("-h")) {
      writeOut(HELP.trimEnd());
      return 0;
    }
    if (action === "--help" || action === "-h" || action === "help") {
      writeOut(HELP.trimEnd());
      return 0;
    }
    const aliasMode = !["tools", "call"].includes(action);
    const { options, positional } = parseOptions(rest, { allowArgs: action === "call", allowWorkspaceFlags: aliasMode });
    const apiUrl = options.apiUrl || env.HONMARU_API_URL;
    const token = env.HONMARU_API_TOKEN;
    const [resource, operation, ...commandArgs] = [action, positional[0], ...positional.slice(1)];
    if (aliasMode && resource === "file" && operation === "share" && ["approve", "decline", "revoke"].includes(commandArgs[0])) {
      await decideWorkspaceFileShare({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "room" && operation === "visual") {
      await roomVisualCommand({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "thread" && ["status", "follow", "leave"].includes(operation)) {
      await threadFollowCommand({ action: operation, positional: commandArgs, options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "agent" && operation === "wake" && ["grants", "revoke"].includes(commandArgs[0])) {
      await agentWakeGrantCommand({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "agent" && operation === "connections") {
      await agentConnectionsCommand({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "agent" && ["members", "peers", "ownership"].includes(operation)) {
      await agentCollaborationCommand({ resource: operation, action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "file" && operation === "purge") {
      await purgeWorkspaceFile({ positional: commandArgs, options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "skill" && operation === "share-link" && ["create", "import"].includes(commandArgs[0])) {
      await skillShareLink({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, secretEnv: env, fetcher, writeOut });
      return 0;
    }
    if (aliasMode && resource === "table" && operation === "contract") {
      await tableContractCommand({ action: commandArgs[0], positional: commandArgs.slice(1), options, apiUrl, sessionToken: env.HONMARU_SESSION_TOKEN, orgId: env.HONMARU_ORG_ID, fetcher, writeOut });
      return 0;
    }
    const client = createMcpClient({ apiUrl, token, fetcher });

    if (action === "sdk") {
      const [sdkAction, tableId] = positional;
      onlyFlags(options, ["out", "contractVersion", "orgId"]);
      if (sdkAction !== "generate" || !tableId || positional.length !== 2 || !options.out) {
        throw new Error("Usage: honmaru workspace sdk generate <table-id> --out <file.ts> [--contract-version SHA256 --org-id ORG].");
      }
      let source, tableName;
      if (options.contractVersion !== undefined) {
        if (!/^[a-f0-9]{64}$/.test(options.contractVersion)) throw new Error("--contract-version must be a SHA-256 contract version.");
        const orgId = options.orgId || env.HONMARU_ORG_ID;
        const sessionToken = env.HONMARU_SESSION_TOKEN;
        if (!orgId) throw new Error("Set HONMARU_ORG_ID or pass --org-id to fetch a pinned table contract.");
        if (!sessionToken) throw new Error("Set HONMARU_SESSION_TOKEN to fetch a pinned table contract.");
        const access = await client.callTool("list_tables");
        if (!access?.structuredContent?.tables?.some((item) => item.id === tableId)) throw new Error("No accessible table matches that ID.");
        const url = new URL(`/tables/${encodeURIComponent(tableId)}/contracts/${options.contractVersion}`, new URL(mcpEndpoint(apiUrl)).origin);
        url.searchParams.set("orgId", orgId);
        const response = await fetcher(url, { method: "GET", redirect: "error", headers: { "x-session-token": sessionToken, accept: "application/json" } });
        if (!response.ok) throw new Error(`Honmaru API returned HTTP ${response.status} while reading the pinned contract.`);
        const pinned = await response.json();
        if (pinned.contractVersion !== options.contractVersion || pinned.contract?.["x-honmaru-table"]?.id !== tableId) throw new Error("Honmaru returned a mismatched pinned contract.");
        source = generateTableSdkFromContract(pinned.contract, pinned.contractVersion);
        tableName = pinned.contract["x-honmaru-table"].name;
      } else {
        const orgId = options.orgId || env.HONMARU_ORG_ID;
        const sessionToken = env.HONMARU_SESSION_TOKEN;
        if (!orgId) throw new Error("Set HONMARU_ORG_ID or pass --org-id to generate a REST client.");
        if (!sessionToken) throw new Error("Set HONMARU_SESSION_TOKEN to generate a REST client.");
        const result = await client.callTool("list_tables");
        const table = result?.structuredContent?.tables?.find((item) => item.id === tableId);
        if (!table) throw new Error("No accessible table matches that ID.");
        source = generateTableSdk(table);
        tableName = table.name;
      }
      await writeFile(options.out, source, { encoding: "utf8", flag: "w" });
      writeOut(`Generated typed client for ${tableName} at ${options.out}`);
      return 0;
    }

    if (action === "tools") {
      if (positional.length) throw new Error("Usage: honmaru workspace tools [--json] [--api-url URL].");
      const tools = await client.listTools();
      writeOut(options.json ? JSON.stringify({ tools }, null, 2) : formatTools(tools));
      return 0;
    }
    if (action === "call") {
      if (positional.length !== 1) throw new Error("Usage: honmaru workspace call <tool> [--args JSON] [--api-url URL].");
      const result = await client.callTool(positional[0], options.args ?? {});
      writeOut(JSON.stringify(result, null, 2));
      return 0;
    }
    if (!aliasMode) throw new Error(`Unknown workspace command: ${action || "(missing)"}. Run honmaru --help.`);
    if (resource === "file" && operation === "upload") {
      await uploadWorkspaceFile({ options, positional: commandArgs, client, apiUrl, token, fetcher, writeOut });
      return 0;
    }
    if (resource === "file" && operation === "download") {
      await downloadWorkspaceFile({ options, positional: commandArgs, client, apiUrl, token, fetcher, writeOut });
      return 0;
    }
    if (resource === "file" && operation === "export") {
      await exportWorkspaceFile({ options, positional: commandArgs, client, apiUrl, fetcher, writeOut });
      return 0;
    }
    if (resource === "file" && operation === "copy") {
      await copyWorkspaceFile({ options, positional: commandArgs, client, apiUrl, token, fetcher, writeOut });
      return 0;
    }
    const command = await resolveWorkspaceCommand(resource, operation, commandArgs, options, env);
    const result = await client.callTool(command.tool, command.args);
    writeOut(formatWorkspaceResult(result, options.json, command));
    if (command.tool === "share_skills_with_agents" && result?.structuredContent?.complete === false) return 2;
    return 0;
  } catch (error) {
    writeError(error instanceof Error ? error.message : "The command failed.");
    return 1;
  }
}

async function tableContractCommand({ action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  onlyFlags(options, ["orgId", "expectedUpdatedAt"]);
  if (!(["list", "publish"].includes(action)) || positional.length !== 1) {
    throw new Error("Usage: honmaru workspace table contract publish <table-id> --expected-updated-at ISO | list <table-id> [--org-id ORG].");
  }
  const [tableId] = positional;
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(tableId)) throw new Error("A valid table ID is required.");
  const workspaceId = options.orgId || configuredOrgId;
  if (!workspaceId) throw new Error("Set HONMARU_ORG_ID or pass --org-id to access a pinned table contract.");
  if (!sessionToken) throw new Error("Set HONMARU_SESSION_TOKEN to access a pinned table contract.");
  const base = new URL(mcpEndpoint(apiUrl)).origin;
  const url = new URL(`/tables/${encodeURIComponent(tableId)}/contracts`, base);
  url.searchParams.set("orgId", workspaceId);
  const init = action === "publish" ? (() => {
    if (typeof options.expectedUpdatedAt !== "string" || !options.expectedUpdatedAt.trim()) throw new Error("--expected-updated-at is required to publish the current table contract.");
    return { method: "POST", redirect: "error", headers: { "x-session-token": sessionToken, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ orgId: workspaceId, expectedUpdatedAt: options.expectedUpdatedAt }) };
  })() : (() => {
    if (options.expectedUpdatedAt !== undefined) throw new Error("--expected-updated-at is only used when publishing a contract.");
    return { method: "GET", redirect: "error", headers: { "x-session-token": sessionToken, accept: "application/json" } };
  })();
  const response = await fetcher(url, init);
  if (!response.ok) throw new Error(`Honmaru API returned HTTP ${response.status} while ${action === "publish" ? "publishing" : "listing"} table contracts.`);
  const result = await response.json();
  writeOut(JSON.stringify(result, null, 2));
}

const MIME_BY_EXTENSION = {
  ".avif":"image/avif", ".csv":"text/csv", ".gif":"image/gif", ".html":"text/html", ".jpeg":"image/jpeg",
  ".jpg":"image/jpeg", ".json":"application/json", ".md":"text/markdown", ".pdf":"application/pdf", ".png":"image/png",
  ".svg":"image/svg+xml", ".txt":"text/plain", ".webp":"image/webp", ".xml":"application/xml", ".yaml":"application/yaml", ".yml":"application/yaml",
};

async function uploadWorkspaceFile({ options, positional, client, apiUrl, token, fetcher, writeOut }) {
  onlyFlags(options, ["scope", "path", "source", "requestId", "contentType"]);
  positionalCount(positional, 0, "honmaru workspace file upload --scope ROOM --path REMOTE_PATH --source LOCAL_PATH --request-id file-UUID [--content-type MIME]");
  for (const key of ["scope", "path", "source", "requestId"]) if (!options[key]?.trim()) throw new Error(`--${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)} is required.`);
  if (!/^file-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(options.requestId)) throw new Error("--request-id must be file- followed by a UUID; reuse it only for the identical upload.");
  const bytes = await readFile(options.source);
  if (bytes.byteLength > 25 * 1024 * 1024) throw new Error("Workspace file uploads are limited to 25 MiB.");
  const contentType = (options.contentType || MIME_BY_EXTENSION[(options.source.match(/\.[^.\\/]+$/)?.[0] || "").toLowerCase()] || "application/octet-stream").toLowerCase();
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(contentType) || contentType.length > 200) throw new Error("--content-type must be a valid MIME type.");
  const reservation = await client.callTool("create_file_upload", {
    scope: options.scope, path: options.path, requestId: options.requestId, contentType,
    size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const transfer = reservation?.structuredContent;
  if (transfer?.saved) {
    writeOut(JSON.stringify({ fileId: transfer.fileId, version: transfer.version, saved: true, replayed: true }));
    return;
  }
  if (typeof transfer?.uploadUrl !== "string" || typeof transfer.uploadId !== "string") throw new Error("Honmaru returned an invalid file upload reservation.");
  const endpoint = new URL(transfer.uploadUrl, mcpEndpoint(apiUrl));
  if (endpoint.origin !== mcpEndpoint(apiUrl).origin || endpoint.pathname !== `/mcp/workspace-uploads/${transfer.uploadId}`) throw new Error("Honmaru returned an unsafe upload URL.");
  const response = await fetcher(endpoint, {
    method: "PUT", redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType, "content-length": String(bytes.byteLength) },
    body: bytes,
  });
  if (!response.ok) {
    let message = `Honmaru file upload returned HTTP ${response.status}.`;
    try { message = (await response.json()).message || message; } catch { /* Keep the status-based message. */ }
    throw new Error(message);
  }
  const saved = await response.json();
  if (saved?.fileId !== transfer.fileId || saved?.saved !== true) throw new Error("Honmaru returned an invalid file upload result.");
  writeOut(JSON.stringify(saved));
}

async function downloadWorkspaceFile({ options, positional, client, apiUrl, token, fetcher, writeOut }) {
  onlyFlags(options, ["version", "output", "dir", "force"]);
  positionalCount(positional, 1, "honmaru workspace file download <file-id> [--version N] [--output PATH | --dir DIRECTORY] [--force]");
  if (options.output && options.dir) throw new Error("Use either --output or --dir, not both.");
  const fileId = positional[0];
  const metadataResult = await client.callTool("get_workspace_file", { fileId });
  const file = metadataResult?.structuredContent?.file;
  if (!file || file.id !== fileId || typeof file.path !== "string") throw new Error("No accessible workspace file matches that ID.");
  const history = await client.callTool("list_file_versions", { fileId, limit: 100 });
  const versions = history?.structuredContent?.versions;
  if (!Array.isArray(versions)) throw new Error("Honmaru returned invalid file history.");
  const requestedVersion = options.version === undefined ? file.version : integerOption(options, "version", { min: 1, required: true });
  const version = versions.find(item => item.version === requestedVersion);
  if (!version || version.kind !== "content" || version.purged) throw new Error("The requested file version is unavailable or purged.");
  const endpoint = new URL(`/mcp/workspace-files/${encodeURIComponent(fileId)}/versions/${requestedVersion}/content`, mcpEndpoint(apiUrl));
  const response = await fetcher(endpoint, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) {
    let message = `Honmaru file download returned HTTP ${response.status}.`;
    try { message = (await response.json()).message || message; } catch { /* Keep the status-based message. */ }
    throw new Error(message);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== version.size) throw new Error("The downloaded file size does not match its version metadata.");
  const output = options.output || join(options.dir || ".", basename(file.path));
  await writeFile(output, bytes, { flag: options.force ? "w" : "wx" });
  writeOut(JSON.stringify({ fileId, version: requestedVersion, output, size: bytes.byteLength }));
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
function validateTemporaryExportUrl(value, apiUrl) {
  let url, base;
  try { url = new URL(value); base = new URL(apiUrl); }
  catch { throw new Error("Honmaru returned an invalid temporary document URL."); }
  if (url.origin !== base.origin || url.username || url.password || url.search || url.hash || !/^\/hx\/document-exports\/[A-Za-z0-9_-]{40,60}$/.test(url.pathname)) {
    throw new Error("Honmaru returned an unsafe temporary document URL.");
  }
  return url;
}

async function exportWorkspaceFile({ options, positional, client, apiUrl, fetcher, writeOut }) {
  onlyFlags(options, ["format", "version", "gatewayId", "dest", "output", "timeoutSeconds", "requestId"]);
  positionalCount(positional, 1, "honmaru workspace file export <file-id> --format pdf|docx --gateway-id NODE [--version N] [--dest WORKSPACE_PATH | --output PATH] [--timeout-seconds N] [--request-id ID]");
  if (!options.format || !["pdf", "docx"].includes(String(options.format).toLowerCase())) throw new Error("--format must be pdf or docx.");
  const format = String(options.format).toLowerCase();
  if (!options.gatewayId?.trim()) throw new Error("--gateway-id is required; choose an eligible connected local document node.");
  if (options.dest && options.output) throw new Error("Use either --dest or --output, not both.");
  const timeoutSeconds = integerOption(options, "timeoutSeconds", { min: 1, max: 240 }) ?? 120;
  const timeoutAt = Date.now() + timeoutSeconds * 1000;
  const fileId = positional[0];
  const metadata = await client.callTool("get_workspace_file", { fileId });
  const file = metadata?.structuredContent?.file;
  if (!file || file.id !== fileId || typeof file.scope !== "string" || typeof file.path !== "string" || !Number.isSafeInteger(file.version) || !Number.isSafeInteger(file.size)) {
    throw new Error("No accessible workspace file matches that ID.");
  }
  const version = options.version === undefined ? file.version : integerOption(options, "version", { min: 1, required: true });
  // History is descending with an exclusive cursor. The first result can
  // still be older if the requested version is missing.
  const exactLookup = version >= 1 && version < Number.MAX_SAFE_INTEGER;
  const limit = exactLookup ? 1 : 100;
  let source = null;
  let before = exactLookup ? version + 1 : undefined;
  for (;;) {
    const history = await client.callTool("list_file_versions", { fileId, limit, ...(before ? { before } : {}) });
    const versions = history?.structuredContent?.versions;
    if (!Array.isArray(versions)) throw new Error("Honmaru returned invalid file history.");
    source = versions.find(item => item.version === version) || null;
    if (exactLookup || source || versions.length < limit) break;
    const oldest = Math.min(...versions.map(item => item.version));
    if (!Number.isSafeInteger(oldest) || oldest <= 1 || (before !== undefined && oldest >= before)) break;
    before = oldest;
  }
  if (!source || source.kind !== "content" || source.purged) throw new Error("The requested source version is unavailable or purged.");
  if (!Number.isSafeInteger(source.size) || source.size < 0 || source.size > 2 * 1024 * 1024) throw new Error("Document sources are limited to 2 MiB.");
  if (!["text/markdown", "text/html"].includes(String(source.contentType || "").split(";")[0].trim().toLowerCase())) {
    throw new Error("Only Markdown and HTML files can be converted.");
  }
  if (options.dest && !options.dest.startsWith("/workspace/")) throw new Error("--dest must be a /workspace/shared/... or /workspace/rooms/... path.");
  if (options.dest && !options.dest.toLowerCase().endsWith(`.${format}`)) throw new Error("--dest extension must match --format.");
  const outputPath = options.output;
  if (outputPath && !outputPath.toLowerCase().endsWith(`.${format}`)) throw new Error("--output extension must match --format.");
  if (outputPath) {
    try { await lstat(outputPath); throw new Error("The local output path already exists; choose another name."); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const requestId = options.requestId?.trim() || `doc-${randomUUID()}`;
  if (!/^[-A-Za-z0-9_]{1,80}$/.test(requestId)) throw new Error("--request-id must contain 1 to 80 letters, numbers, dashes, or underscores.");
  const started = await client.callTool("create_document_export", {
    fileId, version, format, gatewayId: options.gatewayId.trim(), requestId,
    ...(options.dest ? { destination: options.dest, temporary: false } : { temporary: true }),
  });
  let job = started?.structuredContent?.job;
  if (!job || typeof job.id !== "string") throw new Error("Honmaru returned an invalid document export job.");
  let status;
  while (Date.now() < timeoutAt) {
    status = await client.callTool("get_document_export", { jobId: job.id });
    const result = status?.structuredContent;
    if (!result?.job || result.job.id !== job.id) throw new Error("Honmaru returned an invalid document export status.");
    job = result.job;
    if (["succeeded", "failed", "cancelled"].includes(job.status)) break;
    await sleep(Math.min(1000, Math.max(1, timeoutAt - Date.now())));
  }
  if (job.status !== "succeeded") {
    if (!["failed", "cancelled"].includes(job.status)) {
      await client.callTool("cancel_document_export", { jobId: job.id }).catch(() => {});
      throw new Error(`Document export ${job.id} exceeded ${timeoutSeconds} seconds and was cancelled.`);
    }
    throw new Error(`Document export ${job.id} ${job.status}.`);
  }
  if (options.dest) {
    if (!job.fileId || !Number.isSafeInteger(job.version)) throw new Error("Honmaru succeeded without a versioned Workspace artifact.");
    writeOut(JSON.stringify({ fileId: job.fileId, version: job.version, path: job.path, sourceFileId: fileId, sourceVersion: version }));
    return;
  }
  const artifact = status?.structuredContent?.artifact;
  if (!artifact || typeof artifact.downloadUrl !== "string" || !/^[a-f0-9]{64}$/.test(artifact.sha256 || "") || !Number.isSafeInteger(artifact.size) || artifact.size < 5 || artifact.size > 25 * 1024 * 1024) {
    throw new Error("Honmaru returned invalid temporary artifact metadata.");
  }
  const downloadUrl = validateTemporaryExportUrl(artifact.downloadUrl, apiUrl);
  if (!outputPath) {
    writeOut(artifact.downloadUrl);
    return;
  }
  const response = await fetcher(downloadUrl, { method: "GET", redirect: "error" });
  if (!response.ok) throw new Error(`Honmaru temporary document download returned HTTP ${response.status}.`);
  const expectedContentType = format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (artifact.contentType !== expectedContentType || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== expectedContentType) throw new Error("The temporary artifact format does not match --format.");
  const declaredSize = Number(response.headers.get("content-length"));
  if (declaredSize !== artifact.size) throw new Error("The temporary artifact size does not match its metadata.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Honmaru returned an empty temporary artifact body.");
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 25 * 1024 * 1024 || size > artifact.size) { await reader.cancel().catch(() => {}); throw new Error("The temporary artifact exceeded its verified size."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (bytes.length !== artifact.size || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error("The temporary artifact failed its size or SHA-256 check.");
  await writeFile(outputPath, bytes, { flag: "wx" });
  writeOut(JSON.stringify({ output: outputPath, size: bytes.length, sha256: artifact.sha256, expiresAt: artifact.expiresAt }));
}

async function skillShareLink({ action, positional, options, apiUrl, sessionToken, secretEnv, fetcher, writeOut }) {
  const usage = action === "create"
    ? "honmaru workspace skill share-link create <skill-id> --org-id ORG [--expires-in-days 1|7|30|90] --confirm"
    : "honmaru workspace skill share-link import --org-id ORG --token-env ENV_NAME [--agent ID] --confirm";
  if (action === "create") {
    onlyFlags(options, ["orgId", "expiresInDays", "confirm"]);
    positionalCount(positional, 1, usage);
    if (!options.confirm) throw new Error("--confirm is required because anyone with the link can download the Skill package.");
    if (typeof options.orgId !== "string" || !options.orgId.trim()) throw new Error("--org-id is required for human Skill sharing.");
    const days = options.expiresInDays === undefined ? 7 : integerOption(options, "expiresInDays", { min: 1, max: 90, required: true });
    if (![1, 7, 30, 90].includes(days)) throw new Error("--expires-in-days must be 1, 7, 30, or 90.");
    if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
      throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot create public Skill links.");
    }
    let appOrigin;
    try {
      const configured = new URL(secretEnv?.HONMARU_APP_URL || "https://app.honmaruai.com");
      const localHttp = configured.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(configured.hostname);
      if ((configured.protocol !== "https:" && !localHttp) || configured.username || configured.password || configured.search || configured.hash || configured.pathname !== "/") throw new Error();
      appOrigin = configured.origin;
    } catch {
      throw new Error("HONMARU_APP_URL must be an HTTPS origin without credentials, path, query, or fragment (HTTP is allowed only on localhost).");
    }
    const origin = new URL(mcpEndpoint(apiUrl)).origin;
    const endpoint = new URL("/skills/" + encodeURIComponent(positional[0]) + "/shares", origin);
    let response;
    try {
      response = await fetcher(endpoint, {
        method: "POST", redirect: "error",
        headers: { "x-session-token": sessionToken, "content-type": "application/json" },
        body: JSON.stringify({ orgId: options.orgId.trim(), expiresInDays: days, confirmAnyoneWithLink: true }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error("The Skill share link result could not be confirmed. Check share metadata before retrying; the CLI did not retry.");
    }
    if (!response.ok) throw new Error("Honmaru rejected Skill share-link creation (HTTP " + response.status + "). Check share metadata before retrying; the CLI did not retry.");
    let result;
    try { result = await response.json(); }
    catch { throw new Error("Honmaru returned an unreadable Skill share-link result. Check share metadata before retrying; the CLI did not retry."); }
    if (typeof result?.token !== "string" || !/^skl_[a-f0-9]{64}$/.test(result.token) || !result.share || typeof result.share.id !== "string") {
      throw new Error("Honmaru returned an invalid Skill share-link result. Check share metadata before retrying; the CLI did not retry.");
    }
    writeOut(JSON.stringify({
      publicUrl: appOrigin + "/#/skill-share/" + result.token,
      share: result.share,
      warning: "Anyone with this link can inspect and download the complete Skill package until expiry or revocation. The bearer token is shown only once; store it securely.",
    }));
    return;
  }

  onlyFlags(options, ["orgId", "tokenEnv", "agent", "confirm"]);
  positionalCount(positional, 0, usage);
  if (!options.confirm) throw new Error("--confirm is required because this imports a Skill into the workspace.");
  if (typeof options.orgId !== "string" || !options.orgId.trim()) throw new Error("--org-id is required for human Skill import.");
  if (typeof options.tokenEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(options.tokenEnv)) throw new Error("--token-env must name an environment variable, for example HONMARU_SKILL_SHARE_TOKEN.");
  const bearer = secretEnv?.[options.tokenEnv];
  if (typeof bearer !== "string" || !/^skl_[a-f0-9]{64}$/.test(bearer)) {
    throw new Error("The named environment variable must contain a valid Skill share token. Do not pass bearer tokens as command arguments.");
  }
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot import public Skills.");
  }
  const origin = new URL(mcpEndpoint(apiUrl)).origin;
  const endpoint = new URL("/skill-shares/" + bearer + "/import", origin);
  const body = { orgId: options.orgId.trim(), ...(options.agent ? { agentId: options.agent } : {}) };
  let response;
  try {
    response = await fetcher(endpoint, {
      method: "POST", redirect: "error",
      headers: { "x-session-token": sessionToken, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("The Skill import result could not be confirmed. Check the destination Skill list before retrying; the CLI did not retry.");
  }
  if (!response.ok) {
    let code = "";
    try { code = (await response.clone().json())?.code || ""; } catch { /* Keep response details private. */ }
    if (code === "import-may-be-saved") {
      throw new Error("The Skill may already have been imported. Check the destination Skill list before retrying; the CLI did not retry.");
    }
    throw new Error("Honmaru rejected Skill import (HTTP " + response.status + "). Check the destination Skill list before retrying; the CLI did not retry.");
  }
  let result;
  try { result = await response.json(); }
  catch { throw new Error("Honmaru returned an unreadable Skill import result. Check the destination Skill list before retrying; the CLI did not retry."); }
  if (typeof result?.skill?.id !== "string" || typeof result.skill.name !== "string") {
    throw new Error("Honmaru returned an invalid Skill import result. Check the destination Skill list before retrying; the CLI did not retry.");
  }
  writeOut(JSON.stringify({
    skill: { id: result.skill.id, name: result.skill.name, visibility: result.skill.visibility },
    ...(result.source && typeof result.source.name === "string" ? { source: { name: result.source.name, expiresAt: result.source.expiresAt } } : {}),
    installedOnAgent: result.installedOnAgent === true,
  }));
}

async function purgeWorkspaceFile({ positional, options, apiUrl, sessionToken, fetcher, writeOut }) {
  onlyFlags(options, ["orgId", "confirm", "reason", "version", "expectedVersion"]);
  positionalCount(positional, 1, "honmaru workspace file purge <file-id> --org-id ORG --reason TEXT --version N|--expected-version N --confirm");
  if (!options.confirm) throw new Error("--confirm is required because purge is permanent.");
  if (typeof options.orgId !== "string" || !options.orgId.trim()) throw new Error("--org-id is required for human file purge.");
  if (typeof options.reason !== "string" || !options.reason.trim() || options.reason.length > 1000 || /[\u0000-\u001f\u007f]/.test(options.reason)) {
    throw new Error("--reason is required and must be at most 1000 characters without control characters.");
  }
  if ((options.version === undefined) === (options.expectedVersion === undefined)) {
    throw new Error("Choose exactly one of --version for a historical version or --expected-version for a deleted file.");
  }
  const version = options.version === undefined ? undefined : integerOption(options, "version", { min: 1, required: true });
  const expectedVersion = options.expectedVersion === undefined ? undefined : integerOption(options, "expectedVersion", { min: 1, required: true });
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. File purge is never available to Agent API tokens.");
  }

  const origin = new URL(mcpEndpoint(apiUrl)).origin;
  const endpoint = new URL("/hx/files/" + encodeURIComponent(positional[0]) + "/purge", origin);
  endpoint.searchParams.set("orgId", options.orgId.trim());
  const body = { reason: options.reason.trim(), ...(version !== undefined ? { version } : { expectedVersion }) };
  let response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "x-session-token": sessionToken, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("The purge result could not be confirmed. Inspect the file history before retrying; the CLI did not retry.");
  }
  if (!response.ok) {
    throw new Error("Honmaru rejected the purge (HTTP " + response.status + "). Inspect the file history and purge state before retrying; the CLI did not retry.");
  }
  let result;
  try { result = await response.json(); }
  catch { throw new Error("Honmaru returned an unreadable purge result. Inspect the file history before retrying."); }
  if (result?.error || typeof result !== "object" || result === null ||
      (version !== undefined && typeof result.purged !== "boolean") ||
      (expectedVersion !== undefined && (!Number.isSafeInteger(result.purgedCount) || result.purgedCount < 0))) {
    throw new Error("Honmaru returned an invalid purge result. Inspect the file history before retrying.");
  }
  writeOut(JSON.stringify(result));
}

async function roomVisualCommand({ action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  const usage = "honmaru workspace room visual status|remove <room-id> [--org-id ORG] | upload <room-id> --path IMAGE [--org-id ORG] [--content-type MIME]";
  onlyFlags(options, ["orgId", "path", "contentType"]);
  positionalCount(positional, 1, usage);
  if (!["status", "upload", "remove"].includes(action)) throw new Error(usage);
  const workspaceId = typeof options.orgId === "string" && options.orgId.trim() ? options.orgId.trim() : configuredOrgId;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("Set HONMARU_ORG_ID or pass --org-id for Room visual changes.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot change Room visuals.");
  }
  const roomId = positional[0];
  const origin = new URL(mcpEndpoint(apiUrl)).origin;
  const settingsUrl = new URL("/hx/rooms/settings", origin);
  settingsUrl.searchParams.set("orgId", workspaceId);
  settingsUrl.searchParams.set("channel", roomId);
  let settingsResponse;
  try {
    settingsResponse = await fetcher(settingsUrl, { method: "GET", redirect: "error", headers: { "x-session-token": sessionToken, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error("Room settings could not be confirmed. The CLI did not change the visual.");
  }
  if (!settingsResponse.ok) throw new Error(`Honmaru rejected the Room settings read (HTTP ${settingsResponse.status}). The CLI did not change the visual.`);
  const current = await settingsResponse.json().catch(() => null);
  const version = current?.settings?.version;
  if (!current || current.canEdit !== true || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("Honmaru did not return editable Room settings with a current version. The CLI did not change the visual.");
  }
  if (action === "status") {
    if (options.path !== undefined || options.contentType !== undefined) throw new Error("--path and --content-type are only valid with Room visual upload.");
    writeOut(JSON.stringify({ version, hasVisual: Number.isSafeInteger(current.visualVersion) }));
    return;
  }
  if (action === "remove" && current.visualVersion === undefined) {
    writeOut(JSON.stringify({ version, hasVisual: false, unchanged: true }));
    return;
  }

  let body;
  let contentType;
  if (action === "upload") {
    if (typeof options.path !== "string" || !options.path.trim()) throw new Error("--path is required for Room visual upload.");
    const imagePath = resolve(options.path);
    const file = await lstat(imagePath);
    if (file.isSymbolicLink() || !file.isFile()) throw new Error("--path must point to a regular image file, not a symbolic link.");
    if (file.size < 1 || file.size > 2 * 1024 * 1024) throw new Error("Room images must be between 1 byte and 2 MB.");
    body = await readFile(imagePath);
    if (body.length < 1 || body.length > 2 * 1024 * 1024) throw new Error("Room images must be between 1 byte and 2 MB.");
    const byExtension = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"], [".gif", "image/gif"]]);
    contentType = options.contentType || byExtension.get(imagePath.slice(imagePath.lastIndexOf(".")).toLowerCase());
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(contentType)) {
      throw new Error("Use --content-type image/png, image/jpeg, image/webp, or image/gif for an unrecognized image extension.");
    }
  } else if (options.path !== undefined || options.contentType !== undefined) {
    throw new Error("--path and --content-type are only valid with Room visual upload.");
  }

  const endpoint = new URL("/hx/rooms/visual", origin);
  endpoint.searchParams.set("orgId", workspaceId);
  endpoint.searchParams.set("channel", roomId);
  endpoint.searchParams.set("version", String(version));
  let response;
  try {
    response = await fetcher(endpoint, {
      method: action === "upload" ? "POST" : "DELETE",
      redirect: "error",
      headers: { "x-session-token": sessionToken, ...(contentType ? { "content-type": contentType } : {}), accept: "application/json" },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("The Room visual change could not be confirmed. Reload Room settings before retrying; the CLI did not retry.");
  }
  if (!response.ok) throw new Error(`Honmaru rejected the Room visual change (HTTP ${response.status}). Reload Room settings before retrying; the CLI did not retry.`);
  const result = await response.json().catch(() => null);
  if (!result || !Number.isSafeInteger(result.version) || typeof result.hasVisual !== "boolean" || result.hasVisual !== (action === "upload")) {
    throw new Error("Honmaru returned an invalid Room visual result. Reload Room settings before retrying.");
  }
  writeOut(JSON.stringify(result));
}

async function threadFollowCommand({ action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  const usage = `honmaru workspace thread status|follow|leave <room-id> <root-id> [--org-id ORG]`;
  onlyFlags(options, ["orgId"]);
  positionalCount(positional, 2, usage);
  const workspaceId = typeof options.orgId === "string" && options.orgId.trim() ? options.orgId.trim() : configuredOrgId;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("Set HONMARU_ORG_ID or pass --org-id to update Thread follow state.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot change personal Thread follow state.");
  }
  const endpoint = new URL("/channels/thread/notifications", new URL(mcpEndpoint(apiUrl)).origin);
  endpoint.searchParams.set("orgId", workspaceId);
  if (action === "status") {
    endpoint.searchParams.set("channel", positional[0]);
    endpoint.searchParams.set("messageId", positional[1]);
  }
  let response;
  try {
    response = await fetcher(endpoint, {
      method: action === "status" ? "GET" : "PUT",
      redirect: "error",
      headers: { "x-session-token": sessionToken, ...(action === "status" ? {} : { "content-type": "application/json" }), accept: "application/json" },
      ...(action === "status" ? {} : { body: JSON.stringify({ orgId: workspaceId, channel: positional[0], messageId: positional[1], left: action === "leave" }) }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Thread follow state could not be confirmed. Run `honmaru workspace thread status` before retrying; the CLI did not retry.");
  }
  if (!response.ok) throw new Error(`Honmaru rejected the Thread follow change (HTTP ${response.status}). The CLI did not retry.`);
  const result = await response.json().catch(() => null);
  if (!result || typeof result.left !== "boolean" || typeof result.muted !== "boolean" || (action !== "status" && result.left !== (action === "leave"))) {
    throw new Error("Honmaru returned an invalid Thread follow state. Read the Thread state before retrying.");
  }
  writeOut(JSON.stringify({ conversationId: positional[0], threadId: positional[1], left: result.left, muted: result.muted }));
}

async function agentWakeGrantCommand({ action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  const usage = action === "grants"
    ? "honmaru workspace agent wake grants [--org-id ORG]"
    : "honmaru workspace agent wake revoke <grant-id> --confirm [--org-id ORG]";
  onlyFlags(options, action === "revoke" ? ["orgId", "confirm"] : ["orgId"]);
  positionalCount(positional, action === "revoke" ? 1 : 0, usage);
  if (action === "revoke" && !options.confirm) throw new Error("--confirm is required to revoke an Agent wake grant.");
  const workspaceId = typeof options.orgId === "string" && options.orgId.trim() ? options.orgId.trim() : configuredOrgId;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("Set HONMARU_ORG_ID or pass --org-id to manage Agent wake grants.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot manage Agent wake grants.");
  }
  const endpoint = new URL("/hx/agent-wake-grants", new URL(mcpEndpoint(apiUrl)).origin);
  endpoint.searchParams.set("orgId", workspaceId);
  if (action === "revoke") endpoint.searchParams.set("grantId", positional[0]);
  let response;
  try {
    response = await fetcher(endpoint, {
      method: action === "grants" ? "GET" : "DELETE",
      redirect: "error",
      headers: { "x-session-token": sessionToken, accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(action === "grants"
      ? "Agent wake grants could not be fetched. The CLI did not retry."
      : "The Agent wake grant revocation could not be confirmed. Check the grant list before retrying; the CLI did not retry.");
  }
  if (!response.ok) throw new Error(`Honmaru rejected the Agent wake grant request (HTTP ${response.status}). The CLI did not retry.`);
  const result = await response.json().catch(() => null);
  if (action === "revoke") {
    if (!result || result.revoked !== true) throw new Error("Honmaru returned an invalid Agent wake grant revocation result. Check the grant list before retrying.");
    writeOut(JSON.stringify({ revoked: true, grantId: positional[0] }));
    return;
  }
  if (!result || !Array.isArray(result.grants) || !result.grants.every(grant =>
    grant && typeof grant.id === "string" && typeof grant.sourceAgentId === "string" && typeof grant.targetAgentId === "string" &&
    typeof grant.room === "string" && ["once", "ten_minutes", "thread", "room"].includes(grant.scope) &&
    typeof grant.state === "string" && ["active", "expired", "consumed", "revoked"].includes(grant.state))) {
    throw new Error("Honmaru returned an invalid Agent wake grant list.");
  }
  writeOut(JSON.stringify({ grants: result.grants.map(grant => ({
    id: grant.id, sourceAgentId: grant.sourceAgentId, targetAgentId: grant.targetAgentId,
    room: grant.room, thread: typeof grant.thread === "string" ? grant.thread : null,
    scope: grant.scope, createdAt: grant.createdAt || null, expiresAt: grant.expiresAt || null,
    useLimit: Number.isSafeInteger(grant.useLimit) ? grant.useLimit : null,
    useCount: Number.isSafeInteger(grant.useCount) ? grant.useCount : 0, state: grant.state,
  })) }));
}

async function agentConnectionsCommand({ action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  const usage = "honmaru workspace agent connections list <agent-id> [--workflow] [--org-id ORG] or agent connections <app|native|remote|remote-tool|custom-api> <grant|revoke> <agent-id> ... --confirm";
  const selectors = {
    app: { flag: "server", field: "server" },
    native: { flag: "source", field: "source" },
    remote: { flag: "serverId", field: "remoteMcpServerId" },
    "remote-tool": { flag: "serverId", field: "remoteMcpServerId", extraFlag: "tool", extraField: "remoteMcpToolName" },
    "custom-api": { flag: "appId", field: "appId", extraFlag: "connection", extraField: "connectionName" },
  };
  const workspaceId = typeof options.orgId === "string" && options.orgId.trim() ? options.orgId.trim() : configuredOrgId;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("Set HONMARU_ORG_ID or pass --org-id to manage Agent connections.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot manage Agent connections.");
  }
  let method;
  let body;
  let targetAgentId;
  let params = new URLSearchParams({ orgId: workspaceId });
  if (action === "list") {
    onlyFlags(options, ["orgId", "workflow"]);
    positionalCount(positional, 1, usage);
    if (!positional[0]?.trim()) throw new Error("Agent ID is required.");
    if (options.workflow) params.set("workflow", "1");
    method = "GET";
  } else {
    const [kind, operation] = [action, positional[0]];
    const config = selectors[kind];
    if (!config || !["grant", "revoke"].includes(operation)) throw new Error(usage);
    const allowed = ["orgId", "confirm", config.flag, ...(config.extraFlag ? [config.extraFlag] : []), ...(kind === "native" ? ["scope", "shareWithAgent"] : [])];
    onlyFlags(options, allowed);
    positionalCount(positional.slice(1), 1, usage);
    if (!options.confirm) throw new Error("--confirm is required to change Agent connections.");
    const value = options[config.flag];
    if (typeof value !== "string" || !value.trim()) throw new Error(`--${config.flag.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)} is required.`);
    const selector = { [config.field]: value.trim() };
    if (config.extraFlag) {
      const extra = options[config.extraFlag];
      if (typeof extra !== "string" || !extra.trim()) throw new Error(`--${config.extraFlag} is required.`);
      selector[config.extraField] = extra.trim();
    }
    if (kind === "native") {
      if (!["notion", "github", "slack"].includes(value)) throw new Error("--source must be notion, github, or slack.");
      const scope = options.scope || "member";
      if (!["member", "workspace"].includes(scope)) throw new Error("--scope must be member or workspace.");
      selector.scope = scope;
      if (options.shareWithAgent) selector.shareWithAgent = true;
    }
    targetAgentId = positional[1];
    if (!targetAgentId?.trim()) throw new Error("Agent ID is required.");
    if (kind === "app" || kind === "native" || kind === "remote" || kind === "remote-tool" || kind === "custom-api") {
      method = operation === "grant" ? "POST" : "DELETE";
      if (method === "POST") body = { orgId: workspaceId, ...selector };
      else {
        for (const [key, val] of Object.entries(selector)) {
          if (key === "scope" && kind === "native") params.set(key, val);
          else if (key === "shareWithAgent") params.set("shareWithAgent", "1");
          else params.set(key, val);
        }
      }
    }
  }
  const agentId = action === "list" ? positional[0] : targetAgentId;
  const endpoint = new URL(`/hx/agents/${encodeURIComponent(agentId)}/apps`, new URL(mcpEndpoint(apiUrl)).origin);
  for (const [key, value] of params) endpoint.searchParams.set(key, value);
  let response;
  try {
    response = await fetcher(endpoint, { method, redirect: "error", headers: { "x-session-token": sessionToken, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error("Agent connection request could not be confirmed. Check the connection list before retrying; the CLI did not retry.");
  }
  if (!response.ok) throw new Error(`Honmaru rejected the Agent connection request (HTTP ${response.status}). The CLI did not retry.`);
  const result = await response.json().catch(() => null);
  if (!result || !Array.isArray(result.connections) && action !== "list" && !Array.isArray(result.apiConnections)) throw new Error("Honmaru returned an invalid Agent connection response.");
  if (action === "list" && (!["connections", "nativeConnections", "remoteMcpConnections", "apiConnections"].every(key => Array.isArray(result[key])) || (options.workflow && !Array.isArray(result.workflowRemoteMcpConnections)))) throw new Error("Honmaru returned an invalid Agent connection list.");
  const safe = {};
  for (const key of ["connections", "nativeConnections", "remoteMcpConnections", "apiConnections", "workflowRemoteMcpConnections"]) if (Array.isArray(result[key])) safe[key] = result[key];
  writeOut(JSON.stringify(action === "list" ? safe : { changed: true, agentId }));
}

async function agentCollaborationCommand({ resource, action, positional, options, apiUrl, sessionToken, orgId: configuredOrgId, fetcher, writeOut }) {
  const usage = resource === "ownership"
    ? "honmaru workspace agent ownership transfer <agent-id> <member-ref> --version N --confirm"
    : `honmaru workspace agent ${resource} list <agent-id> or ${resource} set <agent-id> <${resource === "members" ? "member-ref" : "member-agent-id"}> --role ... --version N --confirm`;
  const listing = action === "list" && resource !== "ownership";
  const transferring = resource === "ownership" && action === "transfer";
  const changing = action === "set" && resource !== "ownership";
  if (!listing && !transferring && !changing) throw new Error(usage);
  const workspaceId = typeof options.orgId === "string" && options.orgId.trim() ? options.orgId.trim() : configuredOrgId;
  if (typeof workspaceId !== "string" || !workspaceId.trim()) throw new Error("Set HONMARU_ORG_ID or pass --org-id to manage Agent collaboration.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot manage Agent collaboration.");
  }
  onlyFlags(options, listing ? ["orgId"] : ["orgId", "confirm", "version", ...(changing ? ["role"] : [])]);
  positionalCount(positional, listing ? 1 : 2, usage);
  const agentId = positional[0];
  const target = listing ? null : positional[1];
  if (!agentId?.trim() || (!listing && !target?.trim())) throw new Error("Agent ID and target are required.");
  let method = listing ? "GET" : "PUT";
  const params = new URLSearchParams({ orgId: workspaceId });
  let body;
  let path;
  if (listing) {
    path = resource === "members" ? "members" : "agent-members";
  } else {
    if (!options.confirm) throw new Error("--confirm is required to change Agent collaboration.");
    const version = integerOption(options, "version", { min: 0, required: true });
    path = transferring ? "ownership" : resource === "members" ? "members" : "agent-members";
    body = { orgId: workspaceId, expectedVersion: version };
    if (transferring) body.ref = target;
    else {
      const validRoles = resource === "members" ? ["admin", "member", "none"] : ["member", "none"];
      if (!validRoles.includes(options.role)) throw new Error(`--role must be ${validRoles.join(" or ")}.`);
      body.role = options.role;
      if (resource === "members") body.ref = target;
      else body.memberAgentId = target;
    }
  }
  const endpoint = new URL(`/hx/agents/${encodeURIComponent(agentId)}/${path}`, new URL(mcpEndpoint(apiUrl)).origin);
  for (const [key, value] of params) endpoint.searchParams.set(key, value);
  let response;
  try {
    response = await fetcher(endpoint, { method, redirect: "error", headers: { "x-session-token": sessionToken, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error("Agent collaboration request could not be confirmed. Read the current members before retrying; the CLI did not retry.");
  }
  if (!response.ok) throw new Error(`Honmaru rejected the Agent collaboration request (HTTP ${response.status}). The CLI did not retry.`);
  const result = await response.json().catch(() => null);
  if (!result || !Number.isSafeInteger(result.version) || result.version < 0 || (!listing && result.version !== integerOption(options, "version", { min: 0, required: true }) + 1)) throw new Error("Honmaru returned an invalid Agent collaboration response.");
  if (!listing) {
    writeOut(JSON.stringify({ agentId, version: result.version, transferred: transferring }));
    return;
  }
  if (resource === "members") {
    if (!Array.isArray(result.members) || !result.members.every(member => member && typeof member.ref === "string" && typeof member.name === "string" && ["admin", "member"].includes(member.role))
      || !Array.isArray(result.candidates) || !result.candidates.every(member => member && typeof member.ref === "string" && typeof member.name === "string")
      || typeof result.canManage !== "boolean" || typeof result.canAddMembers !== "boolean") throw new Error("Honmaru returned an invalid Agent member list.");
    writeOut(JSON.stringify({ agentId, version: result.version, scope: result.scope, canManage: result.canManage, canAddMembers: result.canAddMembers,
      members: result.members.map(({ ref, name, role, owner, mine }) => ({ ref, name, role, owner: !!owner, mine: !!mine })),
      candidates: result.candidates.map(({ ref, name }) => ({ ref, name })) }));
    return;
  }
  if (!Array.isArray(result.members) || !result.members.every(member => member && typeof member.agentId === "string" && typeof member.name === "string" && member.role === "member")
    || !Array.isArray(result.candidates) || !result.candidates.every(candidate => candidate && typeof candidate.id === "string" && typeof candidate.name === "string")
    || typeof result.canManage !== "boolean") throw new Error("Honmaru returned an invalid Agent peer list.");
  writeOut(JSON.stringify({ agentId, version: result.version, scope: result.scope, managed: !!result.managed, canManage: result.canManage,
    members: result.members.map(({ agentId: peerId, name, role }) => ({ agentId: peerId, name, role })),
    candidates: result.candidates.map(({ id, name }) => ({ agentId: id, name })) }));
}

async function decideWorkspaceFileShare({ action, positional, options, apiUrl, sessionToken, fetcher, writeOut }) {
  const targetName = action === "revoke" ? "share-id" : "request-id";
  const usage = "honmaru workspace file share " + action + " <" + targetName + "> --org-id ORG --confirm";
  onlyFlags(options, ["orgId", "confirm"]);
  positionalCount(positional, 1, usage);
  if (!options.confirm) throw new Error("--confirm is required because this changes public access.");
  if (typeof options.orgId !== "string" || !options.orgId.trim()) throw new Error("--org-id is required for human share decisions.");
  if (typeof sessionToken !== "string" || sessionToken.length < 16 || sessionToken.length > 4096 || /\s/.test(sessionToken)) {
    throw new Error("Set HONMARU_SESSION_TOKEN to a signed-in human session token. Agent API tokens cannot approve public shares.");
  }

  const origin = new URL(mcpEndpoint(apiUrl)).origin;
  const orgId = options.orgId.trim();
  let path, body = {};
  if (action === "approve") {
    path = "/hx/files/share-requests/approve";
    body = { requestId: positional[0] };
  } else if (action === "decline") {
    path = "/hx/files/share-requests/decline";
    body = { requestId: positional[0] };
  } else {
    path = "/hx/files/shares/" + encodeURIComponent(positional[0]) + "/revoke";
  }
  const endpoint = new URL(path, origin);
  endpoint.searchParams.set("orgId", orgId);

  let response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "x-session-token": sessionToken, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("The share decision could not be confirmed. Check the share request or active shares before retrying; the CLI did not retry.");
  }
  if (!response.ok) {
    throw new Error("Honmaru rejected the share decision (HTTP " + response.status + "). Check the current request or share state before retrying; the CLI did not retry.");
  }

  let result;
  try { result = await response.json(); }
  catch { throw new Error("Honmaru returned an unreadable share decision result. Check the current request or share state before retrying."); }
  if (result?.error || typeof result !== "object" || result === null) throw new Error("Honmaru returned an invalid share decision result.");
  if (action === "approve") {
    if (typeof result.shareId !== "string" || typeof result.url !== "string" ||
        !/^\/hx\/public-file-shares\/[A-Za-z0-9_-]{40,60}$/.test(result.url) ||
        typeof result.expiresAt !== "string" || typeof result.allowDownload !== "boolean") {
      throw new Error("Honmaru returned an invalid approval result. Check the current request before retrying.");
    }
    writeOut(JSON.stringify({ shareId: result.shareId, url: new URL(result.url, origin).href, expiresAt: result.expiresAt, allowDownload: result.allowDownload }));
    return;
  }
  if (action === "decline" && (result.requestId !== positional[0] || result.status !== "declined")) {
    throw new Error("Honmaru returned an invalid decline result. Check the current request before retrying.");
  }
  if (action === "revoke" && (result.shareId !== positional[0] || typeof result.revokedAt !== "string")) {
    throw new Error("Honmaru returned an invalid revoke result. Check the current share before retrying.");
  }
  writeOut(JSON.stringify(result));
}

async function copyWorkspaceFile({ options, positional, client, apiUrl, token, fetcher, writeOut }) {
  onlyFlags(options, ["scope", "path", "requestId", "version"]);
  positionalCount(positional, 1, "honmaru workspace file copy <file-id> --scope ROOM --path REMOTE_PATH --request-id file-UUID [--version N]");
  for (const key of ["scope", "path", "requestId"]) if (!options[key]?.trim()) throw new Error(`--${key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)} is required.`);
  if (!/^file-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(options.requestId)) throw new Error("--request-id must be file- followed by a UUID; reuse it only for the identical copy.");
  const fileId = positional[0];
  const metadataResult = await client.callTool("get_workspace_file", { fileId });
  const file = metadataResult?.structuredContent?.file;
  if (!file || file.id !== fileId || typeof file.path !== "string") throw new Error("No accessible workspace file matches that ID.");
  const history = await client.callTool("list_file_versions", { fileId, limit: 100 });
  const versions = history?.structuredContent?.versions;
  if (!Array.isArray(versions)) throw new Error("Honmaru returned invalid file history.");
  const versionNumber = options.version === undefined ? file.version : integerOption(options, "version", { min: 1, required: true });
  const version = versions.find(item => item.version === versionNumber);
  if (!version || version.kind !== "content" || version.purged) throw new Error("The requested file version is unavailable or purged.");
  if (!Number.isSafeInteger(version.size) || version.size < 0 || version.size > 25 * 1024 * 1024 || !version.contentType) throw new Error("This file version cannot be copied by the CLI (maximum 25 MiB).");
  const endpoint = new URL(`/mcp/workspace-files/${encodeURIComponent(fileId)}/versions/${versionNumber}/content`, mcpEndpoint(apiUrl));
  const response = await fetcher(endpoint, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) {
    let message = `Honmaru file download returned HTTP ${response.status}.`;
    try { message = (await response.json()).message || message; } catch { /* Keep the status-based message. */ }
    throw new Error(message);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== version.size) throw new Error("The downloaded file size does not match its version metadata.");
  const reservation = await client.callTool("create_file_upload", {
    scope: options.scope, path: options.path, requestId: options.requestId, contentType: version.contentType,
    size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const transfer = reservation?.structuredContent;
  if (transfer?.saved) {
    writeOut(JSON.stringify({ sourceFileId: fileId, sourceVersion: versionNumber, fileId: transfer.fileId, version: transfer.version, saved: true, replayed: true }));
    return;
  }
  if (typeof transfer?.uploadUrl !== "string" || typeof transfer.uploadId !== "string") throw new Error("Honmaru returned an invalid file upload reservation.");
  const upload = new URL(transfer.uploadUrl, mcpEndpoint(apiUrl));
  if (upload.origin !== mcpEndpoint(apiUrl).origin || upload.pathname !== `/mcp/workspace-uploads/${transfer.uploadId}`) throw new Error("Honmaru returned an unsafe upload URL.");
  const uploaded = await fetcher(upload, {
    method: "PUT", redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": version.contentType, "content-length": String(bytes.byteLength) },
    body: bytes,
  });
  if (!uploaded.ok) {
    let message = `Honmaru file upload returned HTTP ${uploaded.status}.`;
    try { message = (await uploaded.json()).message || message; } catch { /* Keep the status-based message. */ }
    throw new Error(message);
  }
  const saved = await uploaded.json();
  if (saved?.fileId !== transfer.fileId || saved?.saved !== true) throw new Error("Honmaru returned an invalid file upload result.");
  writeOut(JSON.stringify({ sourceFileId: fileId, sourceVersion: versionNumber, ...saved }));
}
