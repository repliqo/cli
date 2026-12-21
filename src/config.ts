import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_API_ORIGIN = "https://api.repliqo.app";
export const RUNNER_KINDS = ["claude", "codex", "t3", "custom"] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];

export type Named = { id: string; name: string };
export type Workspace = Named & { slug: string };

export type ConnectConfig = {
  apiOrigin: string;
  token: string;
  device: Named;
  agent: Named;
  workspace: Workspace;
  mcpUrl: string;
  runner: { kind: RunnerKind; command?: string };
  cwd: string;
  maxRuns: number;
  timeoutMinutes: number;
};

export function isRunnerKind(value: unknown): value is RunnerKind {
  return RUNNER_KINDS.some((kind) => kind === value);
}

/** `$XDG_CONFIG_HOME/repliqo`, `~/.config/repliqo`, or `%APPDATA%\repliqo` on Windows. */
export function configDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    return path.win32.join(
      env.APPDATA || path.win32.join(home, "AppData", "Roaming"),
      "repliqo",
    );
  }
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, ".config");
  return path.posix.join(base, "repliqo");
}

/** One agent paired with this machine, and the file that holds its token. */
export type Pairing = { file: string; config: ConnectConfig };

/** `connect.json`, then `connect.<name>.json` for each further agent (CLI 0.1 called these profiles). */
const PAIRING_FILE = /^connect(\.[A-Za-z0-9_-]+)?\.json$/;

/** Every agent paired with this machine, `connect.json` first. */
export function loadPairings(dir: string): Pairing[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => PAIRING_FILE.test(entry))
    .sort((a, b) => (a === "connect.json" ? -1 : b === "connect.json" ? 1 : a.localeCompare(b)))
    .flatMap((entry) => {
      const file = path.join(dir, entry);
      const config = loadConfig(file);
      return config ? [{ file, config }] : [];
    });
}

/** Where a newly paired agent goes: `connect.json`, else `connect.<agent-name>.json`, kept unique. */
export function newPairingFile(dir: string, taken: string[], agentName: string): string {
  const names = new Set(taken.map((file) => path.basename(file)));
  if (!names.has("connect.json")) return path.join(dir, "connect.json");
  const slug =
    agentName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent";
  for (let n = 1; ; n++) {
    const name = `connect.${n === 1 ? slug : `${slug}-${n}`}.json`;
    if (!names.has(name)) return path.join(dir, name);
  }
}

/** Accepts `https://api.repliqo.app` or `http://localhost:8787/`; returns the bare origin. */
export function normalizeApiOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`"${value}" isn't a valid Repliqo API URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`The Repliqo API URL must be http(s), got "${value}".`);
  }
  return url.origin;
}

function isNamed(value: unknown): value is Named {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.name === "string";
}

function isConfig(value: unknown): value is ConnectConfig {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const runner = record.runner as Record<string, unknown> | undefined;
  const workspace = record.workspace as Record<string, unknown> | undefined;
  return (
    typeof record.apiOrigin === "string" &&
    typeof record.token === "string" &&
    typeof record.mcpUrl === "string" &&
    typeof record.cwd === "string" &&
    typeof record.maxRuns === "number" &&
    typeof record.timeoutMinutes === "number" &&
    isNamed(record.device) &&
    isNamed(record.agent) &&
    typeof workspace?.slug === "string" &&
    isNamed(workspace) &&
    typeof runner === "object" &&
    runner !== null &&
    isRunnerKind(runner.kind) &&
    (runner.command === undefined || typeof runner.command === "string")
  );
}

/** The saved config, or null when the file doesn't exist. */
export function loadConfig(file: string): ConnectConfig | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (!isConfig(value)) {
    throw new Error(
      `${file} is damaged. Delete it and run \`npx repliqo connect\` to pair again.`,
    );
  }
  return value;
}

/** Writes JSON atomically with mode 0600 inside a 0700 directory: these files hold tokens. */
export function writePrivateJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

export function saveConfig(file: string, config: ConnectConfig): void {
  writePrivateJson(file, config);
}

export function deleteConfig(file: string): void {
  rmSync(file, { force: true });
}
