import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { writePrivateJson, type ConnectConfig } from "./config.ts";
import type { Wake } from "./queue.ts";
import {
  findOnPath,
  oneLine,
  spawnCapped,
  wakeSubject,
  windowsSpec,
  type RunOutcome,
  type RunSpec,
} from "./runner.ts";

const MAX_THREADS = 1000;
const WAITING = "T3 Code is waiting for your answer in this conversation's thread.";

/** On PATH, or where T3 Code's desktop app writes its command. */
export function findT3(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  return findOnPath("t3", env) ?? findOnPath("t3", { ...env, PATH: path.join(home, ".t3", "bin") });
}

/** `<agent id>:<conversation id>` to the T3 Code thread that works it, newest last. */
export function loadThreads(file: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    return {}; // none yet, or damaged: the next wake starts a new thread
  }
}

export function rememberThread(file: string, key: string, threadId: string): void {
  const { [key]: _old, ...rest } = loadThreads(file);
  writePrivateJson(
    file,
    Object.fromEntries([...Object.entries(rest), [key, threadId]].slice(-MAX_THREADS)),
  );
}

/**
 * The email's subject, so the thread is easy to find in T3 Code. It's the only
 * text from Repliqo in an argument: no control characters, and none of what
 * cmd.exe would act on inside quotes.
 */
export function threadTitle(payload: unknown): string {
  return oneLine((wakeSubject(payload) ?? "").replace(/[\p{C}"%]/gu, " ")) || "Repliqo";
}

function t3(
  file: string,
  args: string[],
  options: { cwd: string; stdin: string | null; timeoutMs: number; signal: AbortSignal },
) {
  const base: RunSpec = {
    file,
    args,
    env: process.env,
    stdin: options.stdin,
    windowsVerbatimArguments: false,
  };
  const spec =
    process.platform === "win32" ? windowsSpec(base, file, process.env.ComSpec) : base;
  return spawnCapped(spec, options.cwd, options.timeoutMs, options.signal);
}

/** Whether a wake can continue this thread. Null when it's archived or gone. */
async function readThread(
  file: string,
  threadId: string,
  cwd: string,
  signal: AbortSignal,
): Promise<{ waiting: boolean } | null> {
  const result = await t3(file, ["thread", "show", threadId, "--json", "--messages=0"], {
    cwd,
    stdin: null,
    timeoutMs: 30_000,
    signal,
  });
  if (result.code !== 0) return null;
  try {
    const { thread } = JSON.parse(result.stdout) as {
      thread: { archived: boolean; pendingRequestCount: number };
    };
    return thread.archived ? null : { waiting: thread.pendingRequestCount > 0 };
  } catch {
    return null;
  }
}

/**
 * One wake in T3 Code: the first for a conversation starts a thread in the
 * project at `cwd`, later ones continue it. T3 Code runs the thread with the
 * project's own model, tools and permission mode, so unlike the Claude Code and
 * Codex runners nothing is locked down here, and the thread uses T3 Code's own
 * Repliqo sign-in rather than this pairing's token. Stopping the wait doesn't
 * stop the thread. Never throws.
 */
export async function runT3(
  config: Pick<ConnectConfig, "agent" | "cwd" | "timeoutMinutes">,
  wake: Wake,
  options: { verbose: boolean; signal: AbortSignal; threadsFile: string },
): Promise<RunOutcome> {
  try {
    const file = findT3();
    if (!file) return { ok: false, error: "The t3 command wasn't found on this machine." };
    const { cwd } = config;
    const key = `${config.agent.id}:${wake.conversationId}`;
    const known = loadThreads(options.threadsFile)[key];
    const open = known ? await readThread(file, known, cwd, options.signal) : null;
    // `t3 thread send` would hand the wake over as the answer.
    if (open?.waiting) return { ok: false, error: WAITING };

    const result = await t3(
      file,
      known && open
        ? ["thread", "send", known, "-", "--wait"]
        : ["thread", "start", cwd, "-", "--wait", `--title=${threadTitle(wake.payload)}`],
      {
        cwd,
        stdin: wake.prompt,
        timeoutMs: config.timeoutMinutes * 60_000,
        signal: options.signal,
      },
    );
    // Printed as soon as the thread exists, so it's here even when we stopped waiting.
    const started = /^Thread (\S+)$/m.exec(result.stderr)?.[1];
    if (started) rememberThread(options.threadsFile, key, started);
    if (options.verbose && result.stderr.trim()) {
      process.stderr.write(`--- t3 stderr ---\n${result.stderr.trimEnd()}\n---\n`);
    }

    if (result.spawnError) {
      return { ok: false, error: `t3 couldn't start (${result.spawnError.code ?? "error"}).` };
    }
    if (result.timedOut) {
      return {
        ok: false,
        error: `T3 Code was still working after ${config.timeoutMinutes} minutes. The thread carries on there.`,
      };
    }
    if (result.aborted) {
      return {
        ok: false,
        error: "repliqo connect exited before T3 Code finished. The thread carries on there.",
      };
    }
    if (result.code === 2) return { ok: false, error: WAITING };
    if (result.code !== 0) {
      return {
        ok: false,
        error:
          started || open
            ? "The run in T3 Code didn't finish. Open its thread to see why."
            : "T3 Code couldn't start a thread. Check that it's running and that the run directory is one of its projects.",
      };
    }
    return { ok: true, summary: oneLine(result.stdout) || null };
  } catch {
    return { ok: false, error: "The run in T3 Code couldn't be started." };
  }
}

/** What a test wake checks: T3 Code answers and has the run directory as a project. Never throws. */
export async function checkT3(cwd: string): Promise<{ ok: boolean; text: string }> {
  try {
    const file = findT3();
    if (!file) return { ok: false, text: "The t3 command isn't on this machine." };
    const result = await t3(file, ["thread", "list", `--project=${cwd}`], {
      cwd,
      stdin: null,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
    });
    return !result.spawnError && !result.timedOut && result.code === 0
      ? { ok: true, text: "T3 Code is running. A test doesn't start a thread." }
      : { ok: false, text: `T3 Code isn't running, or ${cwd} isn't one of its projects.` };
  } catch {
    return { ok: false, text: "T3 Code couldn't be checked." };
  }
}
