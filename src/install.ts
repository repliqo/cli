import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Runner sign-in that can live in the shell instead of a login file. Services don't inherit the shell. */
const RUNNER_AUTH_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
];

/** One service runs every agent paired with this machine. */
const LAUNCHD_LABEL = "app.repliqo.connect";
const SYSTEMD_UNIT = "repliqo-connect.service";
/** This service, plus CLI 0.1's per-profile ones (`app.repliqo.connect.<profile>`, `repliqo-connect@<profile>`). */
const SERVICE_ENTRY = /^(app\.repliqo\.connect(\.[A-Za-z0-9_-]+)?\.plist|repliqo-connect(@[A-Za-z0-9_-]+)?\.service)$/;

function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** A launchd user agent that starts at login and restarts after a crash (not after a clean exit). */
export function launchdPlist(input: {
  label: string;
  programArguments: string[];
  logFile: string;
  env: Record<string, string>;
}): string {
  const strings = (values: string[], indent: string) =>
    values.map((value) => `${indent}<string>${xml(value)}</string>`).join("\n");
  const env = Object.entries(input.env)
    .map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(input.programArguments, "    ")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(input.logFile)}</string>
</dict>
</plist>
`;
}

/** systemd quoting: backslash-escape `\` and `"`, double `%` (specifiers). */
function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/** A systemd user unit; restarts on failure, stays stopped after a clean exit. */
export function systemdUnit(input: {
  description: string;
  execStart: string[];
  logFile: string;
  env: Record<string, string>;
}): string {
  const execStart = input.execStart
    .map((arg) => systemdQuote(arg).replace(/\$/g, "$$$$"))
    .join(" ");
  const env = Object.entries(input.env)
    .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
    .join("\n");
  return `[Unit]
Description=${input.description}

[Service]
ExecStart=${execStart}
${env}
Restart=on-failure
RestartSec=5
StandardOutput=append:${input.logFile}
StandardError=append:${input.logFile}

[Install]
WantedBy=default.target
`;
}

function serviceDir(): string | null {
  if (process.platform === "darwin") return path.join(homedir(), "Library", "LaunchAgents");
  if (process.platform === "linux") {
    return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "systemd", "user");
  }
  return null;
}

function serviceFile(): string | null {
  const dir = serviceDir();
  if (!dir) return null;
  return path.join(dir, process.platform === "darwin" ? `${LAUNCHD_LABEL}.plist` : SYSTEMD_UNIT);
}

export function logFile(configDir: string): string {
  return path.join(configDir, "connect.log");
}

/** True for CLI 0.1's per-agent services too, so the next install replaces them. */
export function isServiceInstalled(configDir: string): boolean {
  return serviceFilesFor(configDir).length > 0;
}

/**
 * The service files that run the CLI out of this config dir: this one and any
 * left from CLI 0.1. A service for another config dir (XDG_CONFIG_HOME) is left alone.
 */
function serviceFilesFor(configDir: string): string[] {
  const dir = serviceDir();
  if (!dir) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const bundle = path.join(configDir, "bin", "repliqo.mjs");
  return entries
    .filter((entry) => SERVICE_ENTRY.test(entry))
    .map((entry) => path.join(dir, entry))
    .filter((file) => {
      try {
        const text = readFileSync(file, "utf8");
        return text.includes(bundle) || text.includes(xml(bundle));
      } catch {
        return false;
      }
    });
}

/** Stops a service and deletes its file. */
function removeService(file: string): void {
  if (process.platform === "darwin") {
    run("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${path.basename(file, ".plist")}`]);
  } else {
    run("systemctl", ["--user", "disable", "--now", path.basename(file)]);
  }
  rmSync(file, { force: true });
}

function run(file: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().slice(0, 500);
  return { ok: result.status === 0, output: result.error ? result.error.message : output };
}

/** Copies the running bundle to a stable path so clearing the npx cache doesn't break the service. */
function copyBundle(configDir: string): string {
  const source = fileURLToPath(import.meta.url);
  if (!/\.m?js$/.test(source)) {
    throw new Error("Install from the built CLI: npx repliqo connect --install");
  }
  const target = path.join(configDir, "bin", "repliqo.mjs");
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.tmp`;
  copyFileSync(source, temp);
  chmodSync(temp, 0o755);
  renameSync(temp, target);
  return target;
}

export async function installService(input: {
  configDir: string;
}): Promise<{ logFile: string; note: string | null; carried: string[]; replaced: number }> {
  const file = serviceFile();
  if (!file) {
    throw new Error(
      "Background install isn't supported on Windows yet. Keep `npx repliqo connect` running in a terminal.",
    );
  }
  // One process per agent was CLI 0.1's way; this service now runs them all.
  const legacy = serviceFilesFor(input.configDir).filter((entry) => entry !== file);
  for (const entry of legacy) removeService(entry);
  const bundle = copyBundle(input.configDir);
  const log = logFile(input.configDir);
  closeSync(openSync(log, "a", 0o600)); // the log may contain email subjects
  const args = [process.execPath, bundle, "connect"];
  // Services start with a bare PATH; keep the user's so `claude` / `codex` resolve.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    REPLIQO_SERVICE: "1",
  };
  if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  const carried = RUNNER_AUTH_ENV.filter((key) => process.env[key]);
  for (const key of carried) env[key] = process.env[key] as string;
  mkdirSync(path.dirname(file), { recursive: true });

  if (process.platform === "darwin") {
    const label = LAUNCHD_LABEL;
    writeFileSync(file, launchdPlist({ label, programArguments: args, logFile: log, env }));
    chmodSync(file, 0o600); // may hold API keys
    const domain = `gui/${process.getuid?.() ?? 0}`;
    run("launchctl", ["bootout", `${domain}/${label}`]);
    // bootout finishes asynchronously; bootstrap can fail with EIO right after it.
    let result = run("launchctl", ["bootstrap", domain, file]);
    for (let attempt = 0; !result.ok && attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      result = run("launchctl", ["bootstrap", domain, file]);
    }
    if (!result.ok) throw new Error(`launchctl couldn't start the service: ${result.output}`);
    return { logFile: log, note: null, carried, replaced: legacy.length };
  }

  const unit = SYSTEMD_UNIT;
  writeFileSync(
    file,
    systemdUnit({
      description: "Repliqo Connect",
      execStart: args,
      logFile: log,
      env,
    }),
  );
  chmodSync(file, 0o600); // may hold API keys
  // enable + restart (not enable --now) so a reinstall picks up the new bundle.
  for (const step of [["daemon-reload"], ["enable", unit], ["restart", unit]]) {
    const result = run("systemctl", ["--user", ...step]);
    if (!result.ok) {
      throw new Error(
        `systemctl --user ${step.join(" ")} failed: ${result.output || "is systemd running for your user?"}`,
      );
    }
  }
  return {
    logFile: log,
    note: "To keep it running after you log out: loginctl enable-linger $USER",
    carried,
    replaced: legacy.length,
  };
}

/** Removes this service and any left from CLI 0.1; false when nothing was installed. */
export function uninstallService(configDir: string): boolean {
  const files = serviceFilesFor(configDir);
  for (const file of files) removeService(file);
  if (files.length > 0 && process.platform === "linux") run("systemctl", ["--user", "daemon-reload"]);
  return files.length > 0;
}
