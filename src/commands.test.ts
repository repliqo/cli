import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UsageError } from "./api.ts";
import { conversationLine, formatWhen, parseUntil, runCommand } from "./commands.ts";
import { confirmationFor } from "./confirm.ts";

const now = new Date(2026, 11, 20, 15, 0);

describe("formatWhen", () => {
  test("time today, month and day this year, the full date before", () => {
    expect(formatWhen(new Date(2026, 11, 20, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatWhen(new Date(2026, 11, 17, 12).toISOString(), now)).toBe("Dec 17");
    expect(formatWhen(new Date(2025, 4, 6, 12).toISOString(), now)).toBe("2025-05-06");
    expect(formatWhen(undefined, now)).toBe("");
  });
});

describe("conversationLine", () => {
  const row = { id: "c1", at: null, unread: true, from: "Ada Lovelace", subject: "A long subject line about engines", assignees: ["Leo"] };
  test("id, unread dot, sender, subject and assignees", () => {
    expect(conversationLine(row)).toBe(`c1  ${" ".repeat(10)}  ● ${"Ada Lovelace".padEnd(20)}  A long subject line about engines  → Leo`);
  });
  test("cuts the subject, not the assignees, to fit the terminal", () => {
    const line = conversationLine(row, { columns: 60 });
    expect(line.length).toBe(60);
    expect(line).toEndWith("…  → Leo");
  });
});

describe("parseUntil", () => {
  test.each([
    ["2h", new Date(2026, 11, 20, 17, 0)],
    ["3d", new Date(2026, 11, 23, 15, 0)],
    ["1w", new Date(2026, 11, 27, 15, 0)],
    ["tomorrow", new Date(2026, 11, 21, 9, 0)],
    ["2026-12-24", new Date(2026, 11, 24, 9, 0)],
    ["2026-12-24T15:30", new Date(2026, 11, 24, 15, 30)],
    ["2026-12-24T15:30:00Z", new Date(Date.UTC(2026, 11, 24, 15, 30))],
  ])("%s", (input, expected) => {
    expect(parseUntil(input, now)).toBe(expected.toISOString());
  });
  test("rejects the past and nonsense", () => {
    expect(() => parseUntil("2026-01-01", now)).toThrow(/in the future/);
    expect(() => parseUntil("someday", now)).toThrow(UsageError);
  });
});

describe("confirmationFor", () => {
  test("sends and deletes by name; everything else runs as it is", () => {
    expect(confirmationFor("send_reply")).toBe("send");
    expect(confirmationFor("send_reply_draft")).toBe("send");
    expect(confirmationFor("delete_snippet")).toBe("delete");
    expect(confirmationFor("discard_reply_draft")).toBe("delete");
    expect(confirmationFor("revoke_api_key")).toBe("delete");
    expect(confirmationFor("send_test_wake")).toBeNull();
    expect(confirmationFor("archive_conversation")).toBeNull();
  });
});

// A fake /mcp answering the tools the commands use, as an API key sees them.
const calls: { name: string; arguments: Record<string, unknown> }[] = [];
let inboxes = [{ id: "in1", slug: "support", name: "Support" }];
const answers: Record<string, unknown> = {
  list_workspaces: { workspaces: [{ id: "ws1", slug: "fernbrook", name: "Fernbrook" }] },
  get_workspace_context: () => ({
    inboxes,
    members: [{ user_id: "u1", name: "Leo", email: "leo@fernbrook.test" }],
    agents: [{ user_id: "a1", name: "Pip" }],
  }),
  list_conversations: {
    conversations: [
      { id: "c1", subject: "Order 1042", latest_sender: "Ada", is_unread: true, last_message_at: null, assignees: ["Leo"] },
    ],
    next_cursor: { id: "c1" },
  },
  search_conversations: {
    results: [{ conversation_id: "c2", subject: "Invoice", sender: "Bob", is_unread: false, message_at: null }],
    invalid_filters: [{ operator: "status", value: "bogus" }],
  },
  send_reply: { conversation_id: "c1", subject: "Order 1042", sent_to: ["ada@example.com"], sent_cc: [], sent_bcc: [] },
  save_reply_draft: { draft_id: "d1", subject: "Order 1042", to: ["ada@example.com"], cc: [] },
  send_email: { status: "awaiting_approval", approval_id: "ap1" },
  archive_conversation: { conversation_id: "c1", subject: "Order 1042", assignees: [] },
  snooze_conversation: { conversation_id: "c1", subject: "Order 1042", snoozed_until: "2030-01-01T09:00:00.000Z" },
  assign_conversation: { conversation_id: "c1", subject: "Order 1042", assignees: ["Leo", "Pip"] },
};
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const rpc = (await req.json()) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    calls.push(rpc.params);
    const { name, arguments: args } = rpc.params;
    if (name === "get_conversation") {
      return reply({ content: [{ type: "text", text: `Subject: Order 1042\n\nMessages (${args.format ?? "compact"})` }] });
    }
    if (args.conversation_id === "gone") {
      return reply({ content: [{ type: "text", text: "Conversation not found." }], isError: true });
    }
    const answer = answers[name];
    const data = typeof answer === "function" ? answer() : answer;
    return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  },
});
const api = () => `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

const root = mkdtempSync(path.join(tmpdir(), "repliqo-commands-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dir = "";
let out: string[] = [];
let err: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(root, "config-"));
  process.env.REPLIQO_API_KEY = "rq_live_test";
  inboxes = [{ id: "in1", slug: "support", name: "Support" }];
  calls.length = 0;
  out = [];
  err = [];
  spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
  spyOn(console, "error").mockImplementation((line: string) => void err.push(line));
});
afterEach(() => {
  delete process.env.REPLIQO_API_KEY;
});

const run = (name: Parameters<typeof runCommand>[2], ...argv: string[]) => runCommand(dir, api, name, argv);
const last = () => calls.at(-1);

describe("runCommand", () => {
  test("inbox: an inbox by slug, the view and limit, one line each", async () => {
    expect(await run("inbox", "--inbox", "Support", "--view", "later", "--limit", "5")).toBe(0);
    expect(last()).toEqual({
      name: "list_conversations",
      arguments: { workspace_id: "ws1", inbox_id: "in1", view: "later", limit: 5 },
    });
    expect(out[0]).toStartWith("c1  ");
    expect(out[0]).toContain("● Ada");
    expect(out[0]).toEndWith("Order 1042  → Leo");
    expect(out[1]).toBe("(There are more: --limit shows up to 50.)");
  });

  test("search: the words are the query; filters it didn't understand go to stderr", async () => {
    expect(await run("search", "from:bob", "invoice")).toBe(0);
    expect(last()?.arguments).toEqual({ workspace_id: "ws1", query: "from:bob invoice" });
    expect(out[0]).toContain("Invoice");
    expect(err).toEqual(["Not understood, so left out: status:bogus"]);
  });

  test("read: prints the thread's text; --full keeps quoted history", async () => {
    expect(await run("read", "c1", "--full")).toBe(0);
    expect(last()?.arguments).toEqual({ workspace_id: "ws1", conversation_id: "c1", format: "full" });
    expect(out).toEqual(["Subject: Order 1042\n\nMessages (full)"]);
  });

  test("reply: sends, without asking when there's no terminal", async () => {
    expect(await run("reply", "c1", "--message", "On its way.", "--all")).toBe(0);
    expect(calls.map((call) => call.name)).toEqual(["list_workspaces", "send_reply"]);
    expect(last()?.arguments).toEqual({ workspace_id: "ws1", conversation_id: "c1", body: "On its way.", reply_all: true });
    expect(out).toEqual(['✓ Sent "Order 1042" to ada@example.com.']);
  });

  test("reply --draft saves a draft instead", async () => {
    expect(await run("reply", "c1", "--message", "Draft", "--draft")).toBe(0);
    expect(last()?.name).toBe("save_reply_draft");
    expect(out[0]).toStartWith('✓ Saved a reply draft in "Order 1042" to ada@example.com.');
  });

  test("reply --json prints the tool's result", async () => {
    expect(await run("reply", "c1", "--message", "x", "--json")).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ sent_to: ["ada@example.com"] });
  });

  test("reply with no message and no terminal fails before calling anything but the workspace", async () => {
    await expect(run("reply", "c1")).rejects.toThrow(/--message <text>, or --message -/);
    expect(calls.map((call) => call.name)).not.toContain("send_reply");
  });

  test("send: the only inbox is the sender; a send waiting for approval says so", async () => {
    expect(await run("send", "--to", "a@example.com", "--to", "b@example.com", "--subject", "Hi", "--message", "Hello")).toBe(0);
    expect(last()).toEqual({
      name: "send_email",
      arguments: { workspace_id: "ws1", inbox_id: "in1", to: ["a@example.com", "b@example.com"], subject: "Hi", body: "Hello" },
    });
    expect(out[0]).toStartWith("Waiting for approval");
  });

  test("send needs --from when there are several inboxes", async () => {
    inboxes = [...inboxes, { id: "in2", slug: "sales", name: "Sales" }];
    await expect(run("send", "--to", "a@example.com", "--subject", "Hi", "--message", "x")).rejects.toThrow(
      "Say which inbox with --from (support, sales).",
    );
    expect(await run("send", "--to", "a@example.com", "--subject", "Hi", "--message", "x", "--from", "sales")).toBe(0);
    expect(last()?.arguments.inbox_id).toBe("in2");
  });

  test("archive, snooze and assign say what changed", async () => {
    expect(await run("archive", "c1")).toBe(0);
    expect(await run("snooze", "c1", "--until", "2d")).toBe(0);
    expect(typeof last()?.arguments.until).toBe("string");
    expect(await run("assign", "c1", "--to", "leo@fernbrook.test", "--to", "pip")).toBe(0);
    expect(last()?.arguments.assignee_user_ids).toEqual(["u1", "a1"]);
    expect(out[0]).toBe('✓ Archived "Order 1042".');
    expect(out[1]).toStartWith('✓ Snoozed "Order 1042" until ');
    expect(out[2]).toBe('✓ Assigned "Order 1042" to Leo, Pip.');
  });

  test("a tool error exits 1 with its message", async () => {
    expect(await run("archive", "gone")).toBe(1);
    expect(err).toEqual(["Conversation not found."]);
  });

  test.each([
    [["inbox", "--bogus"], /Unknown option '--bogus'/],
    [["inbox", "--view", "spam"], /--view must be open, later or done/],
    [["read"], /Usage: npx repliqo read/],
    [["read", "c1", "c2"], /Usage: npx repliqo read/],
    [["search"], /Usage: npx repliqo search/],
    [["snooze", "c1"], /snooze needs --until/],
    [["assign", "c1"], /assign needs --to/],
    [["assign", "c1", "--to", "nobody"], /No teammate or agent "nobody"/],
    [["send", "--subject", "x", "--message", "x"], /send needs --to/],
  ])("rejects %j", async ([name, ...argv], message) => {
    await expect(run(name as Parameters<typeof runCommand>[2], ...(argv as string[]))).rejects.toThrow(message);
  });
});
