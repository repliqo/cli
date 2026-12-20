// End-to-end smoke test of the built CLI on this OS: a mock Repliqo (pairing,
// ticket, relay socket) and `node dist/repliqo.mjs connect` with a fake
// `claude` on PATH (an npm-style .cmd shim on Windows). Phase 1 pairs one
// agent; phase 2 runs two agents in one process; phase 3 runs a Repliqo tool
// as a generated command and `reply`, with an API key and stdin. Run with Bun after
// `bun run build`; needs Node 22+ on PATH. Exits non-zero on failure.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TOKEN = "rq_dev_SMOKE_token";
// token → the device and agent it pairs (phase 2 seeds Pip and Bit directly).
const DEVICES = new Map([
  [TOKEN, { device: "dev1", agent: { id: "a1", name: "Pip" } }],
  ["rq_dev_SMOKE_pip", { device: "devA", agent: { id: "a1", name: "Pip" } }],
  ["rq_dev_SMOKE_bit", { device: "devB", agent: { id: "a2", name: "Bit" } }],
]);
const PROMPT = 'Repliqo woke you, agent Pip "&calc&" ^ %PATH% <x>.\nWhy: assigned.';
const API_KEY = "rq_live_SMOKE_key";
const REPLY = 'Thanks "&calc&" ^ %PATH% <x>.\nSecond line';
const cliPath = path.resolve(import.meta.dir, "../dist/repliqo.mjs");
const root = mkdtempSync(path.join(tmpdir(), "repliqo-smoke-"));
const bin = path.join(root, "bin");
const runDir = path.join(root, "run");
const report = path.join(root, "report.json");
mkdirSync(bin);
mkdirSync(runDir);

writeFileSync(
  path.join(bin, "fake.mjs"),
  `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
// The relay's test message checks \`claude auth status\`: answer it without
// touching the report, or it can overwrite the wake run's report.
if (args[0] === "auth") process.exit(0);
writeFileSync(${JSON.stringify(report)}, JSON.stringify({ args, stdin: readFileSync(0, "utf8"), token: process.env.REPLIQO_TOKEN }));
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Saved a draft." }));
`,
);
if (process.platform === "win32") {
  writeFileSync(path.join(bin, "claude.cmd"), '@echo off\r\nnode "%~dp0fake.mjs" %*\r\n');
} else {
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec node "${path.join(bin, "fake.mjs")}" "$@"\n`);
  chmodSync(path.join(bin, "claude"), 0o755);
}

const received: any[] = [];
const toolCalls: any[] = [];
let polls = 0;
const revoked = new Set<string>();
const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/connect/pairings" && req.method === "POST") {
      return Response.json(
        { pairingId: "p1", userCode: "WXYZ-4821", pollSecret: "ps", verifyUrl: `${url.origin}/connect?code=WXYZ-4821`, expiresIn: 60, interval: 1 },
        { status: 201 },
      );
    }
    if (url.pathname === "/v1/connect/pairings/p1/poll") {
      if (++polls < 2) return Response.json({ status: "pending" });
      return Response.json({
        status: "approved",
        token: TOKEN,
        device: { id: "dev1", name: "Smoke box" },
        agent: { id: "a1", name: "Pip" },
        workspace: { id: "ws1", name: "Fernbrook", slug: "fernbrook" },
        mcpUrl: `${url.origin}/mcp`,
      });
    }
    if (url.pathname === "/v1/connect/ticket") {
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      const paired = DEVICES.get(token);
      if (!paired || revoked.has(paired.device)) {
        return Response.json({ error: "revoked" }, { status: 401 });
      }
      return Response.json({ ticket: "t1", wsUrl: `ws://${url.host}/v1/connect/ws?device=${paired.device}&ticket=t1` });
    }
    if (url.pathname === "/v1/connect/ws" && srv.upgrade(req, { data: { device: url.searchParams.get("device") ?? "" } })) {
      return;
    }
    if (url.pathname === "/mcp" && req.method === "POST") {
      if (req.headers.get("authorization") !== `Bearer ${API_KEY}`) return new Response("unauthorized", { status: 401 });
      const rpc = (await req.json()) as { id: number; method: string; params: any };
      const result =
        rpc.method === "tools/list"
          ? {
              tools: [
                { name: "list_workspaces", title: "List workspaces", inputSchema: { type: "object", properties: {} } },
                {
                  name: "send_reply",
                  title: "Send reply",
                  inputSchema: {
                    type: "object",
                    properties: {
                      workspace_id: { type: "string" },
                      conversation_id: { type: "string" },
                      body: { type: "string", maxLength: 20000 },
                    },
                    required: ["workspace_id", "conversation_id", "body"],
                  },
                },
              ],
            }
          : rpc.params.name === "list_workspaces"
            ? { content: [{ type: "text", text: "{}" }], structuredContent: { workspaces: [{ id: "ws1", slug: "fernbrook", name: "Fernbrook" }] } }
            : (toolCalls.push(rpc.params), { content: [{ type: "text", text: "Sent." }] });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    data: {} as { device: string },
    open(ws) {
      const { device } = ws.data;
      const agent = [...DEVICES.values()].find((paired) => paired.device === device)?.agent;
      ws.send(JSON.stringify({ type: "hello", device: { id: device, name: "Smoke box" }, agent, workspace: { id: "ws1", name: "Fernbrook" } }));
      ws.send(JSON.stringify({ type: "test", deliveryId: `t-${device}` }));
      ws.send(
        JSON.stringify({
          type: "wake",
          deliveryId: `w-${device}`,
          conversationId: `c-${device}`,
          prompt: PROMPT,
          payload: { type: "agent.wake", data: { reasons: ["assigned"], conversation: { id: `c-${device}`, subject: "Refund" } } },
        }),
      );
    },
    message(ws, raw) {
      if (raw === "ping") return;
      const message = JSON.parse(String(raw));
      received.push(message);
      if (message.type === "run" && message.state !== "started") {
        revoked.add(ws.data.device);
        ws.send(JSON.stringify({ type: "revoked" }));
        ws.close(4003, "Disconnected from Repliqo");
      }
    },
  },
});

const apiOrigin = `http://127.0.0.1:${server.port}`;
const runCli = async (
  args: string[],
  configHome: string,
  extra: { env?: Record<string, string>; input?: string } = {},
) => {
  const child = spawn("node", [cliPath, ...args], {
    cwd: runDir,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      // Never see (or replace) this machine's real launchd / systemd service.
      HOME: path.join(root, "home"),
      XDG_CONFIG_HOME: configHome,
      APPDATA: configHome,
      REPLIQO_API_URL: apiOrigin,
      ...extra.env,
    },
    stdio: [extra.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (extra.input !== undefined) child.stdin?.end(extra.input);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const timer = setTimeout(() => child.kill(), 60_000);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  return { code, output };
};

const failures: string[] = [];
const check = (ok: boolean, what: string) => ok || failures.push(what);
const finished = (deliveryId: string) =>
  received.some((m) => m.type === "run" && m.deliveryId === deliveryId && m.state === "finished");

// Phase 1: pair one agent, take a wake, get disconnected.
const configHome = path.join(root, "config");
const phase1 = await runCli(["connect", "--api", apiOrigin, "--no-browser", "--runner", "claude"], configHome);
const seen = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : null;
check(phase1.code === 1, `exits 1 after being disconnected (got ${phase1.code})`);
check(phase1.output.includes("disconnected from Repliqo"), "prints the disconnect message");
check(received.some((m) => m.type === "ack" && m.deliveryId === "t-dev1"), "acks the test wake");
check(received.some((m) => m.type === "ack" && m.deliveryId === "w-dev1"), "acks the wake");
check(finished("w-dev1"), "reports the run finished");
check(seen?.stdin === PROMPT, "the runner gets the prompt on stdin, unchanged");
check(seen?.token === TOKEN, "the runner gets REPLIQO_TOKEN");
check(Array.isArray(seen?.args) && !seen.args.some((arg: string) => arg.includes(TOKEN)), "the token is not in argv");
check(!existsSync(path.join(configHome, "repliqo", "connect.json")), "deletes its config after being disconnected");

// Phase 2: two agents paired on this machine run in one process.
const configHome2 = path.join(root, "config2");
const pairedDir = path.join(configHome2, "repliqo");
mkdirSync(pairedDir, { recursive: true });
const seed = (file: string, token: string, agent: { id: string; name: string }) =>
  writeFileSync(
    path.join(pairedDir, file),
    JSON.stringify({
      apiOrigin,
      token,
      device: { id: "d", name: "Smoke box" },
      agent,
      workspace: { id: "ws1", name: "Fernbrook", slug: "fernbrook" },
      mcpUrl: `${apiOrigin}/mcp`,
      runner: { kind: "claude" },
      cwd: runDir,
      maxRuns: 2,
      timeoutMinutes: 15,
    }),
  );
seed("connect.json", "rq_dev_SMOKE_pip", { id: "a1", name: "Pip" });
seed("connect.bit.json", "rq_dev_SMOKE_bit", { id: "a2", name: "Bit" });
const listed = await runCli(["status"], configHome2);
check(listed.code === 0 && listed.output.includes("Pip") && listed.output.includes("Bit"), "status lists both agents");
const phase2 = await runCli(["connect"], configHome2);
check(phase2.code === 1, `two agents: exits 1 once both are disconnected (got ${phase2.code})`);
check(finished("w-devA") && finished("w-devB"), "two agents: one process runs a wake for each");
check(/wake\s+Pip\s/.test(phase2.output) && /wake\s+Bit\s/.test(phase2.output), "two agents: log lines name the agent");
check(!existsSync(path.join(pairedDir, "connect.json")) && !existsSync(path.join(pairedDir, "connect.bit.json")), "two agents: deletes each disconnected pairing");

// Phase 3: a Repliqo tool as a generated command, and `reply`, signed in with an API key.
const configHome3 = path.join(root, "config3");
const listedTools = await runCli(["tools"], configHome3, { env: { REPLIQO_API_KEY: API_KEY } });
check(listedTools.code === 0 && listedTools.output.includes("send_reply"), "tools lists the server's tools");
const sent = await runCli(["send-reply", "--conversation-id", "c1", "--body", "-"], configHome3, {
  env: { REPLIQO_API_KEY: API_KEY },
  input: `${REPLY}\n`,
});
check(sent.code === 0 && sent.output.includes("Sent."), `a generated command runs the tool (got ${sent.code})`);
check(toolCalls.at(-1)?.arguments?.body === REPLY, "--body - passes stdin through unchanged");
check(toolCalls.at(-1)?.arguments?.workspace_id === "ws1", "the key's workspace is filled in");
toolCalls.length = 0;
const replied = await runCli(["reply", "c1", "--message", "-"], configHome3, {
  env: { REPLIQO_API_KEY: API_KEY },
  input: `${REPLY}\n`,
});
check(replied.code === 0 && replied.output.includes("Sent."), `reply runs send_reply (got ${replied.code})`);
check(
  toolCalls.at(-1)?.name === "send_reply" && toolCalls.at(-1)?.arguments?.body === REPLY,
  "reply --message - sends stdin unchanged, without asking",
);
const refused = await runCli(["send_reply", "--conversation-id", "c1", "--body", "x"], configHome3, {
  env: { REPLIQO_API_KEY: "rq_live_wrong" },
});
check(refused.code === 3, `a refused key exits 3 (got ${refused.code})`);
server.stop(true);
const output = `${phase1.output}\n--- phase 2 ---\n${listed.output}${phase2.output}\n--- phase 3 ---\n${listedTools.output}${sent.output}${replied.output}${refused.output}`;

rmSync(root, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`Smoke test failed on ${process.platform}:\n- ${failures.join("\n- ")}\n--- CLI output ---\n${output}`);
  process.exit(1);
}
console.log(`Smoke test passed on ${process.platform}.`);
