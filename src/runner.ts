import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectConfig, RunnerKind } from "./config.ts";
import type { Wake } from "./queue.ts";

/**
 * Codex has no --strict-mcp-config, so a run skips the user's config.toml (its
 * MCP servers and plugins) and turns off every built-in that reaches past
 * Repliqo: the shell, the user's ChatGPT apps, browser and computer use, web
 * search. Checked against codex-cli 0.174, where Repliqo is then the only
 * tool server. Exec can't ask for approval, so Repliqo's tools are approved up
 * front; Repliqo's own send policies and approvals still apply. Values carry
 * no quotes (Codex reads a value that isn't TOML as a plain string), so the
 * arguments survive cmd.exe on Windows unchanged.
 */
const CODEX_LOCKDOWN = [
  "approval_policy=never",
  ...[
    "shell_tool",
    "unified_exec",
    "apps",
    "plugins",
    "browser_use",
    "computer_use",
    "image_generation",
    "multi_agent",
  ].map((feature) => `features.${feature}=false`),
  "web_search=disabled",
];

/**
 * Fix mode never edits these, at any depth, and Connect refuses a change that
 * touches them: CI config (a same-repo branch runs its own workflows with the
 * repo's secrets), agent and editor config, git hooks and git metadata.
 */
export const FIX_BLOCKED_NAMES = [
  ".git",
  ".github",
  ".gitlab-ci.yml",
  ".circleci",
  ".claude",
  ".husky",
  ".vscode",
  ".gitmodules",
  ".gitattributes",
];

/**
 * Secret files a Claude Code run never reads, at any depth in its folder, so an
 * email can't talk the agent into quoting them. Claude Code applies
 * Read denies to Grep and Glob too: denied files don't show up in either.
 * Codex runs need no list: with the shell and unified exec off they have no
 * tool that reads a text file (checked against codex-cli 0.174).
 */
export const SECRET_FILE_PATTERNS = [
  ".env",
  ".env.*",
  ".dev.vars",
  "*.pem",
  "*.key",
  "id_rsa*",
  "id_ed25519*",
  ".npmrc",
  ".netrc",
  "credentials.json",
  ".aws/**",
  ".ssh/**",
];

const SECRET_READ_DENIES = SECRET_FILE_PATTERNS.map((pattern) => `Read(**/${pattern})`);

/** Fix mode's only Repliqo tools: read the thread and its images, write notes, show activity. No email. */
const FIX_MCP_TOOLS = [
  "get_conversation",
  "view_attachment",
  "add_internal_comment",
  "set_activity",
].map((tool) => `mcp__repliqo__${tool}`);

const STDOUT_CAP = 1024 * 1024;
const STDERR_CAP = 64 * 1024;
const KILL_GRACE_MS = 5_000;

export type RunSpec = {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Written to the child's stdin, or null for no stdin at all. */
  stdin: string | null;
  windowsVerbatimArguments: boolean;
};

/** `text`: Claude Code's whole final message. */
export type RunOutcome =
  | { ok: true; summary: string | null; text?: string }
  | { ok: false; error: string };

type RunConfig = Pick<
  ConnectConfig,
  "token" | "mcpUrl" | "runner" | "workspace" | "agent" | "cwd" | "timeoutMinutes"
>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export function wakeReasons(payload: unknown): string[] {
  const reasons = asRecord(asRecord(payload)?.data)?.reasons;
  return Array.isArray(reasons) ? reasons.filter((r): r is string => typeof r === "string") : [];
}

export function wakeSubject(payload: unknown): string | null {
  const conversation = asRecord(asRecord(asRecord(payload)?.data)?.conversation);
  return typeof conversation?.subject === "string" ? conversation.subject : null;
}

/** Claude Code expands `${REPLIQO_TOKEN}` from the environment, so the file never holds the token. */
export function claudeMcpConfig(mcpUrl: string): string {
  return JSON.stringify({
    mcpServers: {
      repliqo: {
        type: "http",
        url: mcpUrl,
        headers: { Authorization: "Bearer ${REPLIQO_TOKEN}" },
      },
    },
  });
}

/**
 * Pure: what to spawn for one wake. The token only ever goes into `env`, and
 * the prompt (several lines, with the agent's own name in it) goes on stdin,
 * so no argument ever holds text from Repliqo. `fix` (Claude Code only) runs
 * in a worktree with file edits on and everything else still off.
 */
export function buildRunSpec(input: {
  config: RunConfig;
  wake: Wake;
  mcpConfigFile: string | null;
  fix?: { settingsFile: string };
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): RunSpec {
  const { config, wake, platform } = input;
  const env: NodeJS.ProcessEnv = { ...input.env, REPLIQO_TOKEN: config.token };
  const spec = { env, stdin: null, windowsVerbatimArguments: false };
  if (input.fix && (config.runner.kind !== "claude" || !wake.fix)) {
    throw new Error("Fix mode needs Claude Code and a fix wake.");
  }

  switch (config.runner.kind) {
    case "claude": {
      if (!input.mcpConfigFile) throw new Error("claude needs an MCP config file.");
      const runFlags = [
        "--permission-mode",
        "dontAsk",
        "--output-format",
        "json",
        ...(wake.model ? ["--model", wake.model] : []),
        ...(wake.effort ? ["--effort", wake.effort] : []),
      ];
      if (input.fix && wake.fix) {
        return {
          ...spec,
          file: "claude",
          stdin: wake.fix.prompt,
          args: [
            "-p",
            // Skips user, project and local settings files (so the repo's hooks and
            // anyone's allow rules), and confines file tools to the worktree.
            "--restricted",
            // { "disableAllHooks": true }, for hooks from anywhere else.
            "--settings",
            input.fix.settingsFile,
            "--mcp-config",
            input.mcpConfigFile,
            "--strict-mcp-config",
            // File tools that edit; still no shell and no web.
            "--tools",
            "Read,Grep,Glob,Edit,Write",
            // Both: "Edit" alone doesn't let Write create new files.
            "--allowedTools",
            "Edit",
            "Write",
            ...FIX_MCP_TOOLS,
            "--disallowedTools",
            ...FIX_BLOCKED_NAMES.flatMap((name) => [`Edit(${name})`, `Edit(${name}/**)`]),
            ...SECRET_READ_DENIES,
            ...runFlags,
          ],
        };
      }
      return {
        ...spec,
        file: "claude",
        stdin: wake.prompt,
        args: [
          "-p",
          "--mcp-config",
          input.mcpConfigFile,
          "--strict-mcp-config",
          // Read-only file tools, confined to the run directory; no shell, no web.
          "--tools",
          "Read,Grep,Glob",
          "--allowedTools",
          "mcp__repliqo__*",
          "--disallowedTools",
          ...SECRET_READ_DENIES,
          ...runFlags,
        ],
      };
    }
    case "codex":
      return {
        ...spec,
        file: "codex",
        stdin: wake.prompt,
        args: [
          "exec",
          "--ignore-user-config",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          ...CODEX_LOCKDOWN.flatMap((override) => ["-c", override]),
          "-c",
          `mcp_servers.repliqo.url=${config.mcpUrl}`,
          "-c",
          "mcp_servers.repliqo.bearer_token_env_var=REPLIQO_TOKEN",
          "-c",
          "mcp_servers.repliqo.default_tools_approval_mode=approve",
          ...(wake.model ? ["--model", wake.model] : []),
          ...(wake.effort ? ["-c", `model_reasoning_effort=${wake.effort}`] : []),
          // The prompt comes on stdin.
          "-",
        ],
      };
    case "t3":
      throw new Error("T3 Code runs go through runT3.");
    case "custom": {
      const command = config.runner.command;
      if (!command) throw new Error("The custom runner has no command.");
      return {
        file: platform === "win32" ? "cmd.exe" : "/bin/sh",
        args: platform === "win32" ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
        windowsVerbatimArguments: platform === "win32",
        stdin: JSON.stringify(wake.payload ?? null),
        env: {
          ...env,
          REPLIQO_PROMPT: wake.prompt,
          REPLIQO_MCP_URL: config.mcpUrl,
          REPLIQO_CONVERSATION_ID: wake.conversationId,
          REPLIQO_REASONS: wakeReasons(wake.payload).join(","),
          REPLIQO_WORKSPACE_ID: config.workspace.id,
          REPLIQO_AGENT_NAME: config.agent.name,
          ...(wake.model ? { REPLIQO_MODEL: wake.model } : {}),
          ...(wake.effort ? { REPLIQO_EFFORT: wake.effort } : {}),
        },
      };
    }
  }
}

/**
 * Windows starts only real executables without a shell, and npm installs
 * `claude` and `codex` as `.cmd` shims. A shim runs through cmd.exe; every
 * argument is ours and quote-free (the prompt is on stdin), so quoting each
 * one is enough.
 */
export function windowsSpec(spec: RunSpec, resolved: string, comSpec = "cmd.exe"): RunSpec {
  if (!/\.(cmd|bat)$/i.test(resolved)) return { ...spec, file: resolved };
  const parts = [resolved, ...spec.args];
  if (parts.some((part) => /["%\r\n]/.test(part))) {
    throw new Error("An argument can't be passed through cmd.exe safely.");
  }
  return {
    ...spec,
    file: comSpec,
    args: ["/d", "/s", "/c", `"${parts.map((part) => `"${part}"`).join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

/** Claude's `--output-format json` result: one object, or (with --verbose) an array of messages. */
export function parseClaudeResult(
  stdout: string,
): { isError: boolean; text: string | null; subtype: string | null } | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  const result = asRecord(
    Array.isArray(value)
      ? value.findLast((item) => asRecord(item)?.type === "result")
      : value,
  );
  if (result?.type !== "result") return null;
  return {
    isError: result.is_error === true,
    text: typeof result.result === "string" ? result.result : null,
    subtype: typeof result.subtype === "string" ? result.subtype : null,
  };
}

/** First 80 characters on one line. */
export function oneLine(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Looks through PATH ourselves (no `which`); honours PATHEXT on Windows. */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const extensions =
    platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.join(dir, name + extension);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== "win32") accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // already gone
  }
}

type SpawnResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError: NodeJS.ErrnoException | null;
};

export function spawnCapped(
  spec: RunSpec,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: spec.env,
      stdio: [spec.stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
      // Own process group on POSIX so a timeout can kill everything the agent started.
      detached: process.platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = () => {
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= STDOUT_CAP) return;
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]);
      if (stderr.length > STDERR_CAP) stderr = stderr.subarray(stderr.length - STDERR_CAP);
    });
    if (child.stdin && spec.stdin !== null) {
      child.stdin.on("error", () => {}); // the command may not read stdin
      child.stdin.end(spec.stdin);
    }
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code, exitSignal) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      resolve({
        code,
        signal: exitSignal,
        stdout: Buffer.concat(stdout).subarray(0, STDOUT_CAP).toString("utf8"),
        stderr: stderr.toString("utf8"),
        timedOut,
        aborted,
        spawnError,
      });
    });
  });
}

const LABELS: Record<RunnerKind, string> = {
  claude: "claude",
  codex: "codex",
  t3: "T3 Code",
  custom: "The custom command",
};

/**
 * What a test wake checks on this machine, past the relay that delivered it:
 * the runner is on PATH and signed in. It never starts a run. Never throws.
 */
export async function checkRunner(
  kind: Exclude<RunnerKind, "t3">,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; text: string }> {
  if (kind === "custom") {
    return { ok: true, text: "A test doesn't run your own command." };
  }
  const label = LABELS[kind];
  try {
    const resolved = findOnPath(kind, env, platform);
    if (!resolved) return { ok: false, text: `${label} isn't on this machine's PATH.` };
    const base: RunSpec = {
      file: resolved,
      args: kind === "claude" ? ["auth", "status"] : ["login", "status"],
      env,
      stdin: null,
      windowsVerbatimArguments: false,
    };
    const spec = platform === "win32" ? windowsSpec(base, resolved, env.ComSpec) : base;
    const result = await spawnCapped(spec, tmpdir(), 20_000, new AbortController().signal);
    if (!result.spawnError && !result.timedOut && result.code === 0) {
      return { ok: true, text: `${label} is installed and signed in. A test doesn't start a run.` };
    }
    // Neither status command counts a token in the environment, which is how
    // headless services sign in (install.ts copies these into the service).
    const envToken =
      kind === "codex"
        ? env.CODEX_API_KEY || env.OPENAI_API_KEY
        : env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN;
    if (envToken) {
      return { ok: true, text: `${label} is installed and has a token in its environment. A test doesn't start a run.` };
    }
    return {
      ok: false,
      text: `${label} isn't signed in. Run ${kind === "claude" ? "claude and sign in" : "codex login"}.`,
    };
  } catch {
    return { ok: false, text: `${label} couldn't be checked.` };
  }
}

/**
 * Runs the agent for one wake. Never throws; errors are short sentences without
 * output or secrets. `fixCwd`: run in fix mode inside that worktree.
 */
export async function runAgent(
  config: RunConfig,
  wake: Wake,
  options: { verbose: boolean; signal: AbortSignal; fixCwd?: string },
): Promise<RunOutcome> {
  const kind = config.runner.kind;
  const label = LABELS[kind];
  let tempDir: string | null = null;
  try {
    if (!statSync(config.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return { ok: false, error: "The run directory on this machine no longer exists." };
    }
    let mcpConfigFile: string | null = null;
    let fix: { settingsFile: string } | undefined;
    if (kind === "claude") {
      tempDir = mkdtempSync(path.join(tmpdir(), "repliqo-"));
      mcpConfigFile = path.join(tempDir, "mcp.json");
      writeFileSync(mcpConfigFile, claudeMcpConfig(config.mcpUrl), { mode: 0o600 });
      if (options.fixCwd) {
        fix = { settingsFile: path.join(tempDir, "settings.json") };
        writeFileSync(fix.settingsFile, '{ "disableAllHooks": true }\n', { mode: 0o600 });
      }
    }
    let spec = buildRunSpec({
      config,
      wake,
      mcpConfigFile,
      fix,
      env: process.env,
      platform: process.platform,
    });
    if (process.platform === "win32" && kind !== "custom") {
      const resolved = findOnPath(spec.file);
      if (!resolved) {
        return { ok: false, error: `${label} wasn't found on this machine's PATH.` };
      }
      spec = windowsSpec(spec, resolved, process.env.ComSpec);
    }
    const result = await spawnCapped(
      spec,
      options.fixCwd ?? config.cwd,
      config.timeoutMinutes * 60_000,
      options.signal,
    );
    if (options.verbose && result.stderr.trim()) {
      process.stderr.write(`--- ${label} stderr ---\n${result.stderr.trimEnd()}\n---\n`);
    }

    if (result.spawnError) {
      if (result.spawnError.code === "ENOENT") {
        return { ok: false, error: `${label} wasn't found on this machine's PATH.` };
      }
      return { ok: false, error: `${label} couldn't start (${result.spawnError.code ?? "error"}).` };
    }
    if (result.timedOut) {
      return { ok: false, error: `The run timed out after ${config.timeoutMinutes} minutes.` };
    }
    if (result.aborted) {
      return { ok: false, error: "The run was stopped because repliqo connect exited." };
    }
    if (options.fixCwd && /unknown option[^\n]*--restricted/i.test(result.stderr)) {
      return { ok: false, error: "Claude Code on this machine is too old to open pull requests. Update it." };
    }
    if (result.code !== 0) {
      return {
        ok: false,
        error:
          result.code === null
            ? `${label} was stopped by ${result.signal ?? "a signal"}.`
            : `${label} exited with code ${result.code}.`,
      };
    }
    if (kind !== "claude") return { ok: true, summary: null };

    const parsed = parseClaudeResult(result.stdout);
    if (parsed?.isError) {
      const subtype = parsed.subtype && /^[a-z_]{1,40}$/.test(parsed.subtype) ? ` (${parsed.subtype})` : "";
      return { ok: false, error: `Claude Code reported an error${subtype}.` };
    }
    return { ok: true, summary: parsed?.text ? oneLine(parsed.text) : null, text: parsed?.text ?? undefined };
  } catch {
    return { ok: false, error: `${label} couldn't be started.` };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
