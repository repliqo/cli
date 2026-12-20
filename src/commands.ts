import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { UsageError } from "./api.ts";
import { confirmTool } from "./confirm.ts";
import { callTool, resolveCredential, type Credential, type ToolResult } from "./mcp.ts";
import { isInteractive } from "./setup.ts";
import { resultJson, workspaceId } from "./tools.ts";

/**
 * The handwritten commands (Plan 48, decision 3): reading and replying by
 * hand. They call the same tools as the generated commands and print
 * readable text instead of JSON. Everything else stays generated.
 */

type Json = Record<string, unknown>;
type Option = { type: "string" | "boolean"; multiple?: boolean; short?: string };

const COMMON: Record<string, Option> = {
  json: { type: "boolean" },
  workspace: { type: "string" },
  yes: { type: "boolean" },
  api: { type: "string" },
  verbose: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

const SPECS = {
  inbox: {
    takes: "none",
    options: { inbox: { type: "string" }, view: { type: "string" }, limit: { type: "string" } },
    help: `npx repliqo inbox [--inbox <inbox>] [--view open|later|done] [--limit <n>]

Conversations, newest first: id, time, sender, subject and assignees.
  --inbox <inbox>     One inbox, by its slug, name or id
  --view <view>       open (default), later or done
  --limit <n>         How many, up to 50`,
  },
  read: {
    takes: "conversation",
    options: { full: { type: "boolean" } },
    help: `npx repliqo read <conversation> [--full]

A conversation as text, newest message last.
  --full              Keep quoted history and signatures`,
  },
  search: {
    takes: "query",
    options: { limit: { type: "string" } },
    help: `npx repliqo search <query> [--limit <n>]

Searches conversations, with the same operators as the app (from:, inbox:, status:…).
  --limit <n>         How many, up to 20`,
  },
  reply: {
    takes: "conversation",
    options: { message: { type: "string" }, draft: { type: "boolean" }, all: { type: "boolean" } },
    help: `npx repliqo reply <conversation> [--message <text>] [--draft] [--all]

Replies in a conversation. Repliqo works out the recipients and adds the signature.
  --message <text>    The reply; - reads it from stdin. Without it, $EDITOR opens.
  --draft             Save it as a draft for a teammate to send instead
  --all               Reply to everyone on the thread`,
  },
  send: {
    takes: "none",
    options: {
      to: { type: "string", multiple: true },
      cc: { type: "string", multiple: true },
      bcc: { type: "string", multiple: true },
      subject: { type: "string" },
      from: { type: "string" },
      message: { type: "string" },
    },
    help: `npx repliqo send --to <address> --subject <text> [--message <text>] [--from <inbox>]

Sends a new email.
  --to, --cc, --bcc   Recipients; repeat for several
  --subject <text>    Subject
  --message <text>    The email; - reads it from stdin. Without it, $EDITOR opens.
  --from <inbox>      Inbox to send from, by its slug, name or id (needed when there are several)`,
  },
  archive: {
    takes: "conversation",
    options: {},
    help: `npx repliqo archive <conversation>

Archives a conversation.`,
  },
  snooze: {
    takes: "conversation",
    options: { until: { type: "string" } },
    help: `npx repliqo snooze <conversation> --until <when>

Snoozes a conversation until a time: 2h, 3d, 1w, tomorrow (9:00), a date (9:00 that day) or a date and time.`,
  },
  assign: {
    takes: "conversation",
    options: { to: { type: "string", multiple: true } },
    help: `npx repliqo assign <conversation> --to <person>

Assigns a conversation, replacing its assignees.
  --to <person>       A teammate or agent, by name, email or id; repeat for several`,
  },
} satisfies Record<string, { takes: "none" | "conversation" | "query"; options: Record<string, Option>; help: string }>;

export type CommandName = keyof typeof SPECS;
export const HANDWRITTEN = Object.keys(SPECS) as CommandName[];

export const isHandwritten = (name: string): name is CommandName => Object.hasOwn(SPECS, name);

export function commandHelp(name: CommandName): string {
  return `${SPECS[name].help}

Also: --json (print the tool's result), --workspace <slug>${name === "reply" || name === "send" ? ", --yes (don't ask before sending)" : ""}`;
}

/** "14:34" today, "Dec 17" this year, "2025-05-06" before that; local time. */
export function formatWhen(iso: unknown, now = new Date()): string {
  const date = new Date(typeof iso === "string" ? iso : Number.NaN);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function fit(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

/** One conversation per line: id, time, unread dot, sender, subject, assignees. */
export function conversationLine(
  row: { id: string; at: unknown; unread: boolean; from: string; subject: string; assignees: string[] },
  options: { columns?: number; now?: Date } = {},
): string {
  const head = `${row.id}  ${formatWhen(row.at, options.now).padEnd(10)}  ${row.unread ? "●" : " "} ${fit(row.from, 20).padEnd(20)}  `;
  const tail = row.assignees.length ? `  → ${row.assignees.join(", ")}` : "";
  const room = options.columns ? options.columns - head.length - tail.length : Number.POSITIVE_INFINITY;
  return `${head}${fit(row.subject || "(no subject)", Math.max(10, room))}${tail}`;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** `2h`, `3d`, `1w`, `tomorrow`, `2026-12-24` (9:00 local) or a date and time, as an ISO time in the future. */
export function parseUntil(value: string, now = new Date()): string {
  const input = value.trim().toLowerCase();
  const duration = /^(\d+)\s*(m|h|d|w)$/.exec(input);
  let when: Date;
  if (duration) {
    const minutes = { m: 1, h: 60, d: 1440, w: 10080 }[duration[2] as "m" | "h" | "d" | "w"];
    when = new Date(now.getTime() + Number(duration[1]) * minutes * 60_000);
  } else if (input === "tomorrow") {
    when = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const [year, month, day] = input.split("-").map(Number) as [number, number, number];
    when = new Date(year, month - 1, day, 9);
  } else {
    when = new Date(value.trim()); // with no offset, JavaScript reads a date and time as local
  }
  if (Number.isNaN(when.getTime())) {
    throw new UsageError(`--until takes 2h, 3d, 1w, tomorrow, a date or a date and time, got "${value}".`);
  }
  if (when.getTime() <= now.getTime()) throw new UsageError(`--until has to be in the future, got "${value}".`);
  return when.toISOString();
}

/** A message from --message, `--message -` (stdin), or $EDITOR on a terminal. Never reads stdin unasked. */
function messageBody(command: "reply" | "send", flag: string | undefined): string {
  let body: string;
  if (flag === "-") {
    body = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  } else if (flag !== undefined) {
    body = flag;
  } else if (isInteractive()) {
    body = fromEditor(command);
  } else {
    throw new UsageError(`${command} needs --message <text>, or --message - to read it from stdin.`);
  }
  if (!body.trim()) throw new Error("The message is empty, so nothing was sent.");
  return body;
}

function fromEditor(command: "reply" | "send"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "repliqo-"));
  const file = path.join(dir, `${command}.txt`);
  writeFileSync(file, `\n# Write your ${command === "reply" ? "reply" : "email"} above. Lines starting with # are left out.\n`, {
    mode: 0o600,
  });
  try {
    const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
    const run = spawnSync(`${editor} ${JSON.stringify(file)}`, { stdio: "inherit", shell: true });
    if (run.status !== 0) throw new Error(`${editor} exited with ${run.status ?? run.signal}, so nothing was sent.`);
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => !line.startsWith("#"))
      .join("\n")
      .replace(/^(?:[ \t]*\n)+/, "")
      .trimEnd();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Context = {
  inboxes: { id: string; slug: string; name: string }[];
  people: { id: string; name: string; email?: string }[];
};

async function workspaceContext(credential: Credential, workspace: string): Promise<Context> {
  const result = await callTool(credential, "get_workspace_context", { workspace_id: workspace });
  if (result.isError) throw new Error(result.text || "get_workspace_context failed.");
  const data = (result.structured ?? (resultJson(result) as Json)) as Json;
  const list = (value: unknown) => (Array.isArray(value) ? (value as Json[]) : []);
  return {
    inboxes: list(data.inboxes).map((inbox) => ({ id: text(inbox.id), slug: text(inbox.slug), name: text(inbox.name) })),
    people: [...list(data.members), ...list(data.agents)].map((person) => ({
      id: text(person.user_id),
      name: text(person.name),
      ...(typeof person.email === "string" ? { email: person.email } : {}),
    })),
  };
}

function pickInbox(inboxes: Context["inboxes"], query: string | undefined, flag: string): Context["inboxes"][number] {
  const slugs = inboxes.map((inbox) => inbox.slug).join(", ");
  if (query === undefined) {
    if (inboxes.length === 1 && inboxes[0]) return inboxes[0];
    throw new UsageError(`Say which inbox with ${flag} (${slugs || "none"}).`);
  }
  const wanted = query.trim().toLowerCase();
  const match = inboxes.find(
    (inbox) => inbox.id === query.trim() || inbox.slug.toLowerCase() === wanted || inbox.name.toLowerCase() === wanted,
  );
  if (!match) throw new UsageError(`No inbox "${query}" (${slugs || "none"}).`);
  return match;
}

function pickPerson(people: Context["people"], query: string): Context["people"][number] {
  const wanted = query.trim().toLowerCase();
  const matches = people.filter(
    (person) => person.id === query.trim() || person.email?.toLowerCase() === wanted || person.name.toLowerCase() === wanted,
  );
  if (matches.length === 1 && matches[0]) return matches[0];
  const everyone = people.map((person) => person.email ?? person.name).join(", ");
  throw new UsageError(
    matches.length > 1
      ? `More than one person is called "${query}". Use their email or id.`
      : `No teammate or agent "${query}" (${everyone}).`,
  );
}

/** One line for a send, a queued send or a saved draft. */
function sentLine(data: Json, draft: boolean): string {
  if (data.status === "awaiting_approval") {
    return "Waiting for approval: a person has to approve this email in Repliqo before it's sent.";
  }
  const subject = text(data.subject);
  if (draft) {
    return `✓ Saved a reply draft in "${subject}" to ${strings(data.to).join(", ") || "nobody yet"}. A teammate sends it from Repliqo.`;
  }
  const cc = strings(data.sent_cc);
  return `✓ Sent "${subject}" to ${strings(data.sent_to).join(", ")}${cc.length ? `, cc ${cc.join(", ")}` : ""}.`;
}

function finish(result: ToolResult, json: boolean, describe: (data: Json) => string[]): number {
  if (result.isError) {
    console.error(result.text || "The tool failed.");
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(resultJson(result), null, 2));
    return 0;
  }
  const data = resultJson(result);
  const lines = typeof data === "object" && data !== null && !("text" in data && Object.keys(data).length === 1)
    ? describe(data as Json)
    : [result.text];
  for (const line of lines) console.log(line);
  return 0;
}

function integer(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new UsageError(`${flag} needs a whole number of at least 1, got "${value}".`);
  return number;
}

/** `repliqo inbox|read|search|reply|send|archive|snooze|assign …`. */
export async function runCommand(
  dir: string,
  defaultApi: (flag: string | undefined) => string,
  name: CommandName,
  argv: string[],
): Promise<number> {
  const spec = SPECS[name];
  let values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { ...COMMON, ...spec.options } as Record<string, Option>,
    }));
  } catch (error) {
    const message = (error as Error).message.split("\n")[0] ?? "Invalid arguments.";
    const unknown = /^Unknown option '[^']+'/.exec(message);
    throw new UsageError(`${unknown ? `${unknown[0]}.` : message} Run \`npx repliqo help ${name}\`.`);
  }
  if (values.help) {
    console.log(commandHelp(name));
    return 0;
  }
  const string = (key: string) => (typeof values[key] === "string" ? (values[key] as string) : undefined);
  const list = (key: string) => strings(values[key]);
  const json = values.json === true;
  const yes = values.yes === true;

  let target = "";
  if (spec.takes === "conversation") {
    if (positionals.length !== 1) throw new UsageError(`Usage: ${spec.help.split("\n")[0]}`);
    target = positionals[0] as string;
  } else if (spec.takes === "query") {
    target = positionals.join(" ").trim();
    if (!target) throw new UsageError(`Usage: ${spec.help.split("\n")[0]}`);
  } else if (positionals.length) {
    throw new UsageError(`Unexpected argument "${positionals[0]}".`);
  }
  // Check what can be checked before anything goes over the network.
  const view = string("view");
  if (view !== undefined && !["open", "later", "done"].includes(view)) {
    throw new UsageError(`--view must be open, later or done, got "${view}".`);
  }
  const limit = integer("--limit", string("limit"));
  const until = name === "snooze" ? parseUntil(string("until") ?? missing("snooze", "--until <when>")) : undefined;
  if (name === "assign" && list("to").length === 0) missing("assign", "--to <person>");
  if (name === "send" && list("to").length === 0) missing("send", "--to <address>");
  if (name === "send" && string("subject") === undefined) missing("send", "--subject <text>");

  const credential = resolveCredential(dir, defaultApi(string("api")));
  const workspace = await workspaceId(credential, string("workspace"));
  const call = (tool: string, args: Json) => callTool(credential, tool, { workspace_id: workspace, ...args });
  const conversation = { conversation_id: target };
  const changed = (verb: string) => (data: Json) => [`✓ ${verb} "${text(data.subject)}"${verbSuffix(name, data)}.`];

  switch (name) {
    case "inbox":
    case "search": {
      let args: Json;
      if (name === "inbox") {
        const inbox = string("inbox");
        const inboxId = inbox === undefined ? undefined : pickInbox((await workspaceContext(credential, workspace)).inboxes, inbox, "--inbox").id;
        args = { ...(inboxId ? { inbox_id: inboxId } : {}), ...(view ? { view } : {}), ...(limit ? { limit } : {}) };
      } else {
        args = { query: target, ...(limit ? { limit } : {}) };
      }
      const result = await call(name === "inbox" ? "list_conversations" : "search_conversations", args);
      return finish(result, json, (data) => {
        const rows = (Array.isArray(data.conversations) ? data.conversations : Array.isArray(data.results) ? data.results : []) as Json[];
        const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
        const lines = rows.map((row) =>
          conversationLine(
            {
              id: text(row.id) || text(row.conversation_id),
              at: row.last_message_at ?? row.message_at,
              unread: row.is_unread === true,
              from: text(row.latest_sender) || text(row.sender),
              subject: text(row.subject),
              assignees: strings(row.assignees),
            },
            { columns },
          ),
        );
        const invalid = (Array.isArray(data.invalid_filters) ? data.invalid_filters : []) as Json[];
        if (invalid.length) {
          console.error(`Not understood, so left out: ${invalid.map((entry) => `${text(entry.operator)}:${text(entry.value)}`).join(", ")}`);
        }
        if (!lines.length) return [name === "inbox" ? `Nothing in ${view ?? "open"}.` : "No conversations match."];
        const most = name === "inbox" ? 50 : 20;
        if ((data.next_cursor || data.next_offset) && (limit ?? 0) < most) lines.push(`(There are more: --limit shows up to ${most}.)`);
        return lines;
      });
    }
    case "read": {
      const result = await call("get_conversation", { ...conversation, ...(values.full ? { format: "full" } : {}) });
      return finish(result, json, () => [result.text]);
    }
    case "reply": {
      const draft = values.draft === true;
      const body = messageBody("reply", string("message"));
      const args = { workspace_id: workspace, ...conversation, body, ...(values.all ? { reply_all: true } : {}) };
      const tool = draft ? "save_reply_draft" : "send_reply";
      if (!(await confirmTool(credential, tool, args, { yes }))) return 1;
      return finish(await callTool(credential, tool, args), json, (data) => [sentLine(data, draft), ...warning(data)]);
    }
    case "send": {
      const inbox = pickInbox((await workspaceContext(credential, workspace)).inboxes, string("from"), "--from");
      const body = messageBody("send", string("message")); // after the inbox, so a typo there doesn't lose it
      const args: Json = {
        workspace_id: workspace,
        inbox_id: inbox.id,
        to: list("to"),
        ...(list("cc").length ? { cc: list("cc") } : {}),
        ...(list("bcc").length ? { bcc: list("bcc") } : {}),
        subject: string("subject"),
        body,
      };
      if (!(await confirmTool(credential, "send_email", args, { yes, from: `${inbox.name} (${inbox.slug})` }))) return 1;
      return finish(await callTool(credential, "send_email", args), json, (data) => [sentLine(data, false), ...warning(data)]);
    }
    case "archive":
      return finish(await call("archive_conversation", conversation), json, changed("Archived"));
    case "snooze":
      return finish(await call("snooze_conversation", { ...conversation, until }), json, changed("Snoozed"));
    case "assign": {
      const { people } = await workspaceContext(credential, workspace);
      const ids = list("to").map((query) => pickPerson(people, query).id);
      return finish(await call("assign_conversation", { ...conversation, assignee_user_ids: ids }), json, changed("Assigned"));
    }
  }
}

function missing(command: string, flag: string): never {
  throw new UsageError(`${command} needs ${flag}.`);
}

function warning(data: Json): string[] {
  return typeof data.warning === "string" ? [data.warning] : [];
}

function verbSuffix(name: CommandName, data: Json): string {
  if (name === "snooze" && typeof data.snoozed_until === "string") {
    return ` until ${new Date(data.snoozed_until).toLocaleString()}`;
  }
  if (name === "assign") return ` to ${strings(data.assignees).join(", ") || "nobody"}`;
  return "";
}
