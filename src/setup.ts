import { execFileSync, spawn } from "node:child_process";
import { hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import { ApiError, createPairing, pollPairing, type Approval, type Platform } from "./api.ts";
import type { ConnectConfig, RunnerKind } from "./config.ts";
import { findOnPath } from "./runner.ts";
import { findT3 } from "./t3.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function platformName(): Platform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

/** "Sam's Mac mini" on macOS, the hostname elsewhere. */
function deviceName(): string {
  if (process.platform === "darwin") {
    try {
      const name = execFileSync("scutil", ["--get", "ComputerName"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (name) return name;
    } catch {
      // fall through
    }
  }
  return hostname();
}

/** Only ever opens an http(s) URL, passed as one argument. */
export function openBrowser(url: string): boolean {
  // Over SSH or without a display the page would open where nobody is looking.
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return false;
  const desktop =
    process.platform === "darwin" ||
    process.platform === "win32" ||
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  if (!desktop) return false;
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:") return false;
  const [file, args] =
    process.platform === "darwin"
      ? ["open", [parsed.href]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", parsed.href]]
        : ["xdg-open", [parsed.href]];
  try {
    const child = spawn(file, args, {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Device-code pairing: print the code, open the page, poll until approved. */
export async function pairDevice(apiOrigin: string, openPage: boolean): Promise<Approval> {
  const pairing = await createPairing(apiOrigin, {
    deviceName: deviceName(),
    platform: platformName(),
  });
  const opened = openPage && openBrowser(pairing.verifyUrl);
  console.log(`  Pair this machine at ${pairing.verifyUrl}`);
  console.log(
    `  Code: ${pairing.userCode}   (${opened ? "opened in your browser" : "open the link on any device"})`,
  );
  console.log("  Waiting…");

  const deadline = Date.now() + pairing.expiresIn * 1000;
  const interval = Math.max(1, pairing.interval) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    let result;
    try {
      result = await pollPairing(apiOrigin, pairing);
    } catch {
      continue; // a blip; keep polling until the code expires
    }
    if (result.status === "approved") {
      console.log(`  ✓ Connected to ${result.agent.name} in ${result.workspace.name}`);
      const { status: _status, ...approval } = result;
      return approval;
    }
    if (result.status === "denied") {
      throw new ApiError("Pairing was declined in the browser.");
    }
    if (result.status === "expired") break;
  }
  throw new ApiError("The pairing code expired. Run `npx repliqo connect` to try again.");
}

/** The runner the flags fully decide, or null when we have to ask. */
export function runnerFromFlags(flags: {
  runner?: RunnerKind;
  customCommand?: string;
}): ConnectConfig["runner"] | null {
  if (flags.runner === "custom") {
    return flags.customCommand ? { kind: "custom", command: flags.customCommand } : null;
  }
  return flags.runner ? { kind: flags.runner } : null;
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Numbered prompt: "Which agent CLI should run Pip?". `customOnly` skips to the command. */
export async function promptRunner(
  agentName: string,
  customOnly: boolean,
): Promise<ConnectConfig["runner"]> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // Without a listener, readline swallows Ctrl+C and the question never settles.
  prompt.on("SIGINT", () => {
    prompt.close();
    console.log();
    process.exit(130);
  });
  try {
    if (customOnly) return { kind: "custom", command: await askCommand(prompt) };
    const claude = findOnPath("claude") !== null;
    const codex = findOnPath("codex") !== null;
    const t3 = findT3() !== null;
    const fallback = claude ? "1" : codex ? "2" : t3 ? "3" : "4";
    console.log(`  Which agent CLI should run ${agentName}?`);
    console.log(`    1. Claude Code (${claude ? "found" : "not found"})`);
    console.log(`    2. Codex (${codex ? "found" : "not found"})`);
    console.log(`    3. T3 Code (${t3 ? "found" : "not found"})`);
    console.log("    4. Custom command");
    for (;;) {
      const answer = (await prompt.question(`  Choose 1-4 [${fallback}]: `)).trim() || fallback;
      if (answer === "1" || answer === "2") {
        const kind = answer === "1" ? "claude" : "codex";
        if (!(kind === "claude" ? claude : codex)) {
          console.log(`  ${kind} isn't on your PATH yet; runs will fail until it is.`);
        }
        return { kind };
      }
      if (answer === "3") {
        if (!t3) console.log("  The t3 command isn't on this machine yet; runs will fail until it is.");
        return { kind: "t3" };
      }
      if (answer === "4") return { kind: "custom", command: await askCommand(prompt) };
    }
  } finally {
    prompt.close();
  }
}

async function askCommand(prompt: ReturnType<typeof createInterface>): Promise<string> {
  for (;;) {
    const command = (await prompt.question("  Command to run on each wake: ")).trim();
    if (command) return command;
  }
}
