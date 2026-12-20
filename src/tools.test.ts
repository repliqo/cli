import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UsageError } from "./api.ts";
import { kindOf, listTools, parseToolArgs, runTool, toolUsage, type ToolDef } from "./tools.ts";

// Shapes copied from Repliqo's real tools/list.
const sendReply: ToolDef = {
  name: "send_reply",
  title: "Send reply",
  description: "Send a reply in a conversation.",
  inputSchema: {
    type: "object",
    properties: {
      workspace_id: { type: "string", description: "Workspace id (from list_workspaces)" },
      conversation_id: { type: "string" },
      body: { type: "string", maxLength: 20000, description: "Plain-text reply" },
      reply_all: { type: "boolean" },
      priority: { anyOf: [{ type: "string", enum: ["low", "high"] }, { type: "null" }] },
      limit: { type: "integer" },
      conversation_ids: { type: "array", items: { type: "string" } },
      switches: { type: "array", items: { type: "string", enum: ["send", "archive"] } },
      steps: { type: "array", items: { type: "object", properties: {} } },
      folder_id: { anyOf: [{ type: "string" }, { type: "null" }] },
    },
    required: ["workspace_id", "conversation_id", "body"],
  },
};

const noStdin = () => {
  throw new Error("stdin read");
};
const parse = (argv: string[], stdin: () => string = noStdin) => parseToolArgs(sendReply, argv, stdin);

describe("kindOf", () => {
  test("unwraps nullable values and simple arrays", () => {
    const props = sendReply.inputSchema.properties!;
    expect(kindOf(props.priority!)).toEqual({ base: "string", enumValues: ["low", "high"], array: false, nullable: true });
    expect(kindOf(props.conversation_ids!)).toEqual({ base: "string", array: true, nullable: false });
    expect(kindOf(props.steps!).base).toBe("json");
    expect(kindOf({ type: ["integer", "null"] })).toEqual({ base: "integer", array: false, nullable: true });
  });
});

describe("parseToolArgs", () => {
  test("kebab-case flags become the tool's arguments, typed", () => {
    expect(
      parse([
        "--conversation-id", "c1",
        "--body=Thanks!",
        "--reply-all",
        "--priority", "high",
        "--limit", "5",
        "--conversation-ids", "a", "--conversation_ids", "b",
        "--switches", "send",
        "--steps", '[{"x":1}]',
        "--json",
      ]),
    ).toEqual({
      args: {
        conversation_id: "c1",
        body: "Thanks!",
        reply_all: true,
        priority: "high",
        limit: 5,
        conversation_ids: ["a", "b"],
        switches: ["send"],
        steps: [{ x: 1 }],
      },
      json: true,
      help: false,
      yes: false,
    });
  });

  test("--no-* turns a boolean off and clears a nullable value", () => {
    expect(parse(["--conversation-id", "c1", "--body", "x", "--no-reply-all", "--no-folder-id"]).args).toMatchObject({
      reply_all: false,
      folder_id: null,
    });
  });

  test("- reads a text flag from stdin, without the final newline", () => {
    expect(parse(["--conversation-id", "c1", "--body", "-"], () => "Line one\nLine two\n").args.body).toBe("Line one\nLine two");
  });

  test("--input supplies arguments; flags win", () => {
    expect(parse(["--input", '{"conversation_id":"c1","body":"from input"}', "--body", "from flag"]).args).toEqual({
      conversation_id: "c1",
      body: "from flag",
    });
  });

  test("--workspace is kept for the caller; workspace_id isn't required up front", () => {
    expect(parse(["--conversation-id", "c1", "--body", "x", "--workspace", "fernbrook"]).workspace).toBe("fernbrook");
  });

  test("--help skips the required check", () => {
    expect(parse(["--help"]).help).toBe(true);
  });

  test.each([
    [["--body", "x"], /send_reply needs --conversation-id/],
    [["--conversation-id", "c1", "--body", "x", "--bogus", "1"], /has no flag --bogus/],
    [["--conversation-id", "c1", "--body", "x", "--priority", "urgent"], /must be one of low, high/],
    [["--conversation-id", "c1", "--body", "x", "--limit", "2.5"], /whole number/],
    [["--conversation-id", "c1", "--body", "x", "--steps", "nope"], /takes JSON/],
    [["--conversation-id"], /needs a value/],
    [["--conversation-id", "--body", "x"], /needs a value/],
    [["c1"], /Unexpected argument/],
    [["--conversation-id", "c1", "--body", "x", "--no-limit"], /can't be turned off/],
    [["--input", "[1]"], /JSON object/],
  ])("rejects %j", (argv, message) => {
    expect(() => parse(argv)).toThrow(message);
    expect(() => parse(argv)).toThrow(UsageError);
  });

  test("only one flag reads stdin", () => {
    const tool: ToolDef = {
      name: "t",
      inputSchema: { properties: { a: { type: "string" }, b: { type: "string" } } },
    };
    expect(() => parseToolArgs(tool, ["--a", "-", "--b", "-"], () => "x")).toThrow(/Only one flag/);
  });
});

describe("toolUsage", () => {
  test("lists required flags first and explains each flag", () => {
    const usage = toolUsage(sendReply);
    expect(usage).toContain("send_reply — Send reply");
    expect(usage).toContain("Usage: npx repliqo send_reply --conversation-id <string> --body <string> [flags]");
    expect(usage).toContain("--workspace-id <string>\n      Workspace id (from list_workspaces) (defaults to your workspace");
    expect(usage).toContain("--priority <low|high>\n      (--no-priority for none)");
    expect(usage).toContain("--reply-all\n      (--no-reply-all for false)");
    expect(usage).toContain('--body <string>\n      Plain-text reply (required; "-" reads stdin)');
    expect(usage).not.toContain('--conversation-id <string>\n      (required; "-"');
  });
});

// A fake /mcp: tools/list and tools/call, as an API key sees them.
let listCalls = 0;
let tools: ToolDef[] = [];
const calls: { name: string; arguments: Record<string, unknown> }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const rpc = (await req.json()) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "tools/list") {
      listCalls++;
      return reply({ tools });
    }
    calls.push(rpc.params);
    if (rpc.params.name === "list_workspaces") {
      const data = { workspaces: [{ id: "ws1", slug: "fernbrook", name: "Fernbrook" }] };
      return reply({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
    }
    if (rpc.params.name === "send_reply" && rpc.params.arguments.body === "fail") {
      return reply({ content: [{ type: "text", text: "thread_changed: read it again" }], isError: true });
    }
    return reply({ content: [{ type: "text", text: `sent ${rpc.params.arguments.body}` }], structuredContent: { ok: true } });
  },
});
const api = () => `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

const root = mkdtempSync(path.join(tmpdir(), "repliqo-tools-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let dir = "";
let out: string[] = [];
let err: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(root, "config-"));
  process.env.REPLIQO_API_KEY = "rq_live_test";
  tools = [sendReply, { name: "list_workspaces", title: "List workspaces", inputSchema: { type: "object", properties: {} } }];
  listCalls = 0;
  calls.length = 0;
  out = [];
  err = [];
  spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
  spyOn(console, "error").mockImplementation((line: string) => void err.push(line));
});
afterEach(() => {
  delete process.env.REPLIQO_API_KEY;
});

describe("runTool", () => {
  test("fills in the workspace, calls the tool and prints its text", async () => {
    expect(await runTool(dir, api, ["send_reply", "--conversation-id", "c1", "--body", "Hi"])).toBe(0);
    expect(calls.at(-1)).toEqual({
      name: "send_reply",
      arguments: { conversation_id: "c1", body: "Hi", workspace_id: "ws1" },
    });
    expect(out).toEqual(["sent Hi"]);
  });

  test("accepts the kebab-case tool name and prints --json from structuredContent", async () => {
    expect(await runTool(dir, api, ["send-reply", "--conversation-id", "c1", "--body", "Hi", "--json", "--workspace", "fernbrook"])).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toEqual({ ok: true });
  });

  test("a tool error exits 1 with the tool's message", async () => {
    expect(await runTool(dir, api, ["send_reply", "--conversation-id", "c1", "--body", "fail"])).toBe(1);
    expect(err).toEqual(["thread_changed: read it again"]);
  });

  test("caches the tool list, and refreshes it once for an unknown tool", async () => {
    await runTool(dir, api, ["list_workspaces"]);
    await runTool(dir, api, ["list_workspaces"]);
    expect(listCalls).toBe(1);
    tools.push({ name: "brand_new", inputSchema: { type: "object", properties: {} } });
    expect(await runTool(dir, api, ["brand_new"])).toBe(0);
    expect(listCalls).toBe(2);
  });

  test("an unknown tool is a usage error with suggestions", async () => {
    await expect(runTool(dir, api, ["send_replies"])).rejects.toThrow(/Did you mean send_reply/);
  });

  test("tools lists names and titles, and filters", async () => {
    expect(await listTools(dir, api(), "reply", false)).toBe(0);
    expect(out[0]).toBe("send_reply  Send reply");
    expect(out.at(-1)).toContain("1 tool.");
  });
});
