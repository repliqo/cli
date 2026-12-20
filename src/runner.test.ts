import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectConfig } from "./config.ts";
import {
  buildRunSpec,
  checkRunner,
  FIX_BLOCKED_NAMES,
  SECRET_FILE_PATTERNS,
  claudeMcpConfig,
  oneLine,
  parseClaudeResult,
  runAgent,
  wakeReasons,
  wakeSubject,
  windowsSpec,
} from "./runner.ts";

const TOKEN = "rq_dev_secret_token_123";

const config = (runner: ConnectConfig["runner"]) => ({
  token: TOKEN,
  mcpUrl: "https://api.repliqo.app/mcp",
  runner,
  workspace: { id: "ws_1", name: "Fernbrook Studio", slug: "fernbrook" },
  agent: { id: "u_pip", name: "Pip" },
  cwd: "/srv/app",
  timeoutMinutes: 15,
});

const wake = {
  deliveryId: "dl_1",
  conversationId: "conv_1",
  prompt: "Repliqo woke you.",
  payload: { data: { reasons: ["assigned", "mentioned"], conversation: { subject: "Refund" } } },
};

const spec = (runner: ConnectConfig["runner"], platform: NodeJS.Platform = "darwin") =>
  buildRunSpec({
    config: config(runner),
    wake,
    mcpConfigFile: "/tmp/repliqo-x/mcp.json",
    env: { PATH: "/usr/bin", HOME: "/home/me" },
    platform,
  });

describe("buildRunSpec", () => {
  test("claude", () => {
    const result = spec({ kind: "claude" });
    expect(result.file).toBe("claude");
    expect(result.args).toEqual([
      "-p",
      "--mcp-config",
      "/tmp/repliqo-x/mcp.json",
      "--strict-mcp-config",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "mcp__repliqo__*",
      "--disallowedTools",
      ...SECRET_FILE_PATTERNS.map((pattern) => `Read(**/${pattern})`),
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "json",
    ]);
    expect(result.stdin).toBe("Repliqo woke you.");
    expect(result.env.REPLIQO_TOKEN).toBe(TOKEN);
    expect(result.env.PATH).toBe("/usr/bin");
  });

  test("claude runs can't read secret files in their folder", () => {
    const readOnly = spec({ kind: "claude" });
    const fix = buildRunSpec({
      config: config({ kind: "claude" }),
      wake: { ...wake, fix: { prompt: "x" } },
      mcpConfigFile: "/tmp/repliqo-x/mcp.json",
      fix: { settingsFile: "/tmp/s.json" },
      env: {},
      platform: "darwin",
    });
    for (const result of [readOnly, fix]) {
      const denied = result.args.slice(result.args.indexOf("--disallowedTools") + 1);
      for (const rule of [
        "Read(**/.env)",
        "Read(**/.env.*)",
        "Read(**/.dev.vars)",
        "Read(**/*.pem)",
        "Read(**/*.key)",
        "Read(**/id_rsa*)",
        "Read(**/id_ed25519*)",
        "Read(**/.npmrc)",
        "Read(**/.netrc)",
        "Read(**/credentials.json)",
        "Read(**/.aws/**)",
        "Read(**/.ssh/**)",
      ]) {
        expect(denied).toContain(rule);
      }
      // Every rule survives cmd.exe.
      expect(() => windowsSpec(result, "C:\\npm\\claude.cmd")).not.toThrow();
    }
  });

  test("codex runs keep every tool that could read a file switched off", () => {
    const args = spec({ kind: "codex" }).args;
    for (const override of ["features.shell_tool=false", "features.unified_exec=false"]) {
      expect(args).toContain(override);
    }
    expect(args).toContain("read-only");
  });

  test("codex", () => {
    const result = spec({ kind: "codex" });
    expect(result.file).toBe("codex");
    expect(result.args).toEqual([
      "exec",
      "--ignore-user-config",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-c",
      "approval_policy=never",
      "-c",
      "features.shell_tool=false",
      "-c",
      "features.unified_exec=false",
      "-c",
      "features.apps=false",
      "-c",
      "features.plugins=false",
      "-c",
      "features.browser_use=false",
      "-c",
      "features.computer_use=false",
      "-c",
      "features.image_generation=false",
      "-c",
      "features.multi_agent=false",
      "-c",
      "web_search=disabled",
      "-c",
      "mcp_servers.repliqo.url=https://api.repliqo.app/mcp",
      "-c",
      "mcp_servers.repliqo.bearer_token_env_var=REPLIQO_TOKEN",
      "-c",
      "mcp_servers.repliqo.default_tools_approval_mode=approve",
      "-",
    ]);
    expect(result.stdin).toBe("Repliqo woke you.");
    expect(result.env.REPLIQO_TOKEN).toBe(TOKEN);
  });

  test("custom on POSIX runs through /bin/sh with context in env and payload on stdin", () => {
    const result = spec({ kind: "custom", command: "./agent.sh --fast" });
    expect(result.file).toBe("/bin/sh");
    expect(result.args).toEqual(["-c", "./agent.sh --fast"]);
    expect(JSON.parse(result.stdin ?? "")).toEqual(wake.payload);
    expect(result.env).toMatchObject({
      REPLIQO_TOKEN: TOKEN,
      REPLIQO_PROMPT: "Repliqo woke you.",
      REPLIQO_MCP_URL: "https://api.repliqo.app/mcp",
      REPLIQO_CONVERSATION_ID: "conv_1",
      REPLIQO_REASONS: "assigned,mentioned",
      REPLIQO_WORKSPACE_ID: "ws_1",
      REPLIQO_AGENT_NAME: "Pip",
    });
  });

  test("model and effort from the wake reach each runner", () => {
    const withSettings = (runner: ConnectConfig["runner"]) =>
      buildRunSpec({
        config: config(runner),
        wake: { ...wake, model: "opus", effort: "high" },
        mcpConfigFile: "/tmp/repliqo-x/mcp.json",
        env: {},
        platform: "darwin",
      });
    expect(withSettings({ kind: "claude" }).args.slice(-4)).toEqual(["--model", "opus", "--effort", "high"]);
    expect(withSettings({ kind: "codex" }).args.slice(-5)).toEqual([
      "--model",
      "opus",
      "-c",
      "model_reasoning_effort=high",
      "-",
    ]);
    expect(withSettings({ kind: "custom", command: "./agent.sh" }).env).toMatchObject({
      REPLIQO_MODEL: "opus",
      REPLIQO_EFFORT: "high",
    });
    expect(spec({ kind: "claude" }).args).not.toContain("--model");
    expect(spec({ kind: "custom", command: "./agent.sh" }).env.REPLIQO_MODEL).toBeUndefined();
  });

  test("fix mode: Claude Code edits a worktree, nothing else opens up", () => {
    const result = buildRunSpec({
      config: config({ kind: "claude" }),
      wake: { ...wake, fix: { prompt: "Change the code." } },
      mcpConfigFile: "/tmp/repliqo-x/mcp.json",
      fix: { settingsFile: "/tmp/repliqo-x/settings.json" },
      env: {},
      platform: "darwin",
    });
    expect(result.stdin).toBe("Change the code.");
    expect(result.args).toEqual([
      "-p",
      "--restricted",
      "--settings",
      "/tmp/repliqo-x/settings.json",
      "--mcp-config",
      "/tmp/repliqo-x/mcp.json",
      "--strict-mcp-config",
      "--tools",
      "Read,Grep,Glob,Edit,Write",
      "--allowedTools",
      "Edit",
      "Write",
      "mcp__repliqo__get_conversation",
      "mcp__repliqo__view_attachment",
      "mcp__repliqo__add_internal_comment",
      "mcp__repliqo__set_activity",
      "--disallowedTools",
      ...FIX_BLOCKED_NAMES.flatMap((name) => [`Edit(${name})`, `Edit(${name}/**)`]),
      ...SECRET_FILE_PATTERNS.map((pattern) => `Read(**/${pattern})`),
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "json",
    ]);
    for (const blocked of ["Edit(.github/**)", "Edit(.claude/**)", "Edit(.husky/**)", "Edit(.git/**)", "Edit(.vscode/**)"]) {
      expect(result.args).toContain(blocked);
    }
    expect(result.args.join(" ")).not.toMatch(/Bash|WebFetch|WebSearch|mcp__repliqo__\*|send_/);
    expect([result.file, ...result.args].join(" ")).not.toContain(TOKEN);
    // Every argument survives cmd.exe.
    expect(() => windowsSpec(result, "C:\\npm\\claude.cmd")).not.toThrow();
  });

  test("fix mode needs Claude Code and a fix wake", () => {
    const fixSpec = (runner: ConnectConfig["runner"], fixWake: boolean) => () =>
      buildRunSpec({
        config: config(runner),
        wake: fixWake ? { ...wake, fix: { prompt: "x" } } : wake,
        mcpConfigFile: "/tmp/repliqo-x/mcp.json",
        fix: { settingsFile: "/tmp/s.json" },
        env: {},
        platform: "darwin",
      });
    expect(fixSpec({ kind: "codex" }, true)).toThrow();
    expect(fixSpec({ kind: "custom", command: "./a.sh" }, true)).toThrow();
    expect(fixSpec({ kind: "claude" }, false)).toThrow();
    // Without the fix option a fix wake still runs read-only.
    const readOnly = buildRunSpec({
      config: config({ kind: "claude" }),
      wake: { ...wake, fix: { prompt: "x" } },
      mcpConfigFile: "/tmp/repliqo-x/mcp.json",
      env: {},
      platform: "darwin",
    });
    expect(readOnly.args).toContain("Read,Grep,Glob");
    expect(readOnly.stdin).toBe("Repliqo woke you.");
  });

  test("custom on Windows runs through cmd.exe", () => {
    const result = spec({ kind: "custom", command: "agent.cmd" }, "win32");
    expect(result.file).toBe("cmd.exe");
    expect(result.args).toEqual(["/d", "/s", "/c", '"agent.cmd"']);
    expect(result.windowsVerbatimArguments).toBe(true);
  });

  test.each([
    [{ kind: "claude" }],
    [{ kind: "codex" }],
    [{ kind: "custom", command: "./agent.sh" }],
  ] as const)("the token never appears in argv (%j)", (runner) => {
    const result = spec(runner);
    expect([result.file, ...result.args].join(" ")).not.toContain(TOKEN);
    expect(result.stdin ?? "").not.toContain(TOKEN);
  });
});

describe("windowsSpec", () => {
  test("an .exe runs directly", () => {
    const result = windowsSpec(spec({ kind: "claude" }), "C:\\Tools\\claude.exe");
    expect(result.file).toBe("C:\\Tools\\claude.exe");
    expect(result.windowsVerbatimArguments).toBe(false);
  });

  test("an npm .cmd shim runs through cmd.exe with every argument quoted", () => {
    const result = windowsSpec(
      spec({ kind: "codex" }),
      "C:\\Users\\Ann Lee\\AppData\\Roaming\\npm\\codex.CMD",
      "C:\\Windows\\system32\\cmd.exe",
    );
    expect(result.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(result.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(result.args[3]).toStartWith('""C:\\Users\\Ann Lee\\AppData\\Roaming\\npm\\codex.CMD" "exec"');
    expect(result.args[3]).toEndWith('"-""');
    expect(result.windowsVerbatimArguments).toBe(true);
    expect(result.stdin).toBe("Repliqo woke you.");
  });

  test("refuses arguments cmd.exe would mangle", () => {
    const base = spec({ kind: "claude" });
    expect(() => windowsSpec({ ...base, args: ["%PATH%"] }, "claude.cmd")).toThrow();
    expect(() => windowsSpec({ ...base, args: ['a"b'] }, "claude.cmd")).toThrow();
  });
});

// Spawns fake `claude` and `codex` from PATH: a shell script here, an npm-style
// .cmd shim on Windows, so CI on each OS covers the real spawn path.
describe("runAgent spawns the runner from PATH", () => {
  test.each(["claude", "codex"] as const)("%s", async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), "repliqo-fake-"));
    const report = path.join(dir, "report.json");
    writeFileSync(
      path.join(dir, "fake.mjs"),
      `import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
const configAt = args.indexOf("--mcp-config");
const mcpConfig = configAt >= 0 ? readFileSync(args[configAt + 1], "utf8") : null;
writeFileSync(process.env.REPLIQO_FAKE_REPORT, JSON.stringify({ args, stdin, token: process.env.REPLIQO_TOKEN, mcpConfig }));
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "done" }));
`,
    );
    if (process.platform === "win32") {
      writeFileSync(
        path.join(dir, `${kind}.cmd`),
        `@echo off\r\n"${process.execPath}" "%~dp0fake.mjs" %*\r\n`,
      );
    } else {
      writeFileSync(
        path.join(dir, kind),
        `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`,
      );
      chmodSync(path.join(dir, kind), 0o755);
    }
    const prompt = 'Repliqo woke you, agent Pip "&calc&" ^ %PATH% <x>.\nWhy: assigned.';
    const saved = { PATH: process.env.PATH, report: process.env.REPLIQO_FAKE_REPORT };
    process.env.PATH = `${dir}${path.delimiter}${saved.PATH ?? ""}`;
    process.env.REPLIQO_FAKE_REPORT = report;
    try {
      const outcome = await runAgent(
        { ...config({ kind }), cwd: dir },
        { ...wake, prompt },
        { verbose: false, signal: new AbortController().signal },
      );
      expect(outcome).toEqual(kind === "claude" ? { ok: true, summary: "done", text: "done" } : { ok: true, summary: null });
      const seen = JSON.parse(readFileSync(report, "utf8"));
      expect(seen.stdin).toBe(prompt);
      expect(seen.token).toBe(TOKEN);
      expect(seen.args).toEqual(spec({ kind }).args.map((arg: string) =>
        arg === "/tmp/repliqo-x/mcp.json" ? expect.any(String) : arg,
      ));
      if (kind === "claude") expect(seen.mcpConfig).toContain("${REPLIQO_TOKEN}");
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.report === undefined) delete process.env.REPLIQO_FAKE_REPORT;
      else process.env.REPLIQO_FAKE_REPORT = saved.report;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A test wake checks the runner without starting a run: fake `claude` and
// `codex` that exit with REPLIQO_FAKE_EXIT and record their arguments.
describe("checkRunner", () => {
  const withFakeRunner = async (
    kind: "claude" | "codex",
    check: (dir: string) => Promise<void>,
  ) => {
    const dir = mkdtempSync(path.join(tmpdir(), "repliqo-check-"));
    writeFileSync(
      path.join(dir, "fake.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(process.env.REPLIQO_FAKE_REPORT, JSON.stringify(process.argv.slice(2)));
process.exit(Number(process.env.REPLIQO_FAKE_EXIT));
`,
    );
    if (process.platform === "win32") {
      writeFileSync(path.join(dir, `${kind}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0fake.mjs" %*\r\n`);
    } else {
      writeFileSync(path.join(dir, kind), `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`);
      chmodSync(path.join(dir, kind), 0o755);
    }
    try {
      await check(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const envFor = (dir: string, exit: number, extra: NodeJS.ProcessEnv = {}) => ({
    PATH: dir,
    ComSpec: process.env.ComSpec,
    SystemRoot: process.env.SystemRoot,
    REPLIQO_FAKE_EXIT: String(exit),
    REPLIQO_FAKE_REPORT: path.join(dir, "args.json"),
    ...extra,
  });

  test.each([
    ["claude", ["auth", "status"]],
    ["codex", ["login", "status"]],
  ] as const)("%s signed in", async (kind, args) => {
    await withFakeRunner(kind, async (dir) => {
      const result = await checkRunner(kind, envFor(dir, 0));
      expect(result.ok).toBe(true);
      expect(result.text).toContain("signed in");
      expect(JSON.parse(readFileSync(path.join(dir, "args.json"), "utf8"))).toEqual([...args]);
    });
  });

  test.each(["claude", "codex"] as const)("%s signed out", async (kind) => {
    await withFakeRunner(kind, async (dir) => {
      const result = await checkRunner(kind, envFor(dir, 1));
      expect(result).toEqual({
        ok: false,
        text: `${kind} isn't signed in. Run ${kind === "claude" ? "claude and sign in" : "codex login"}.`,
      });
    });
  });

  test.each([
    ["codex", { CODEX_API_KEY: "sk-test" }],
    ["claude", { CLAUDE_CODE_OAUTH_TOKEN: "oauth-test" }],
    ["claude", { ANTHROPIC_API_KEY: "sk-ant-test" }],
  ] as const)("%s with a token in its environment counts as ready", async (kind, extra) => {
    await withFakeRunner(kind, async (dir) => {
      const result = await checkRunner(kind, envFor(dir, 1, extra));
      expect(result.ok).toBe(true);
    });
  });

  test("a runner missing from PATH", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "repliqo-check-"));
    try {
      expect(await checkRunner("codex", { PATH: dir })).toEqual({
        ok: false,
        text: "codex isn't on this machine's PATH.",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a custom command is never run by a test", async () => {
    expect(await checkRunner("custom", { PATH: "" })).toEqual({
      ok: true,
      text: "A test doesn't run your own command.",
    });
  });
});

test("claude MCP config holds the env reference, not the token", () => {
  const text = claudeMcpConfig("https://api.repliqo.app/mcp");
  expect(text).not.toContain(TOKEN);
  expect(JSON.parse(text)).toEqual({
    mcpServers: {
      repliqo: {
        type: "http",
        url: "https://api.repliqo.app/mcp",
        headers: { Authorization: "Bearer ${REPLIQO_TOKEN}" },
      },
    },
  });
});

describe("parseClaudeResult", () => {
  test("single result object", () => {
    expect(
      parseClaudeResult('{"type":"result","subtype":"success","is_error":false,"result":"Replied."}'),
    ).toEqual({ isError: false, text: "Replied.", subtype: "success" });
  });

  test("array of messages takes the last result", () => {
    const stdout = JSON.stringify([
      { type: "system" },
      { type: "result", is_error: true, subtype: "error_max_turns" },
    ]);
    expect(parseClaudeResult(stdout)).toEqual({
      isError: true,
      text: null,
      subtype: "error_max_turns",
    });
  });

  test("garbage is null", () => {
    expect(parseClaudeResult("not json")).toBeNull();
    expect(parseClaudeResult('{"type":"assistant"}')).toBeNull();
  });
});

test("payload helpers tolerate missing fields", () => {
  expect(wakeReasons(wake.payload)).toEqual(["assigned", "mentioned"]);
  expect(wakeSubject(wake.payload)).toBe("Refund");
  expect(wakeReasons(null)).toEqual([]);
  expect(wakeSubject({ data: { conversation: { subject: null } } })).toBeNull();
});

test("oneLine flattens and truncates to 80 characters", () => {
  expect(oneLine("Replied to\n  the customer.")).toBe("Replied to the customer.");
  const long = oneLine("x".repeat(200));
  expect(long.length).toBe(80);
  expect(long.endsWith("…")).toBe(true);
});
