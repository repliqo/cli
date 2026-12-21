#!/usr/bin/env node
import { mkdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { login, signOut, whoami, workspace } from "./account.ts";
import { ApiError, CLI_VERSION, deleteDevice, NetworkError, NotSignedInError, UsageError } from "./api.ts";
import { COMMANDS, HELP, parseCliArgs, type CliOptions } from "./args.ts";
import {
  configDir,
  DEFAULT_API_ORIGIN,
  deleteConfig,
  loadConfig,
  loadPairings,
  newPairingFile,
  normalizeApiOrigin,
  saveConfig,
  type ConnectConfig,
  type Pairing,
} from "./config.ts";
import { installService, isServiceInstalled, logFile, uninstallService } from "./install.ts";
import { formatDuration, logEvent } from "./log.ts";
import { RunQueue, type Wake } from "./queue.ts";
import { startRelay, type Relay, type RelayEnd } from "./relay.ts";
import { runFixWake } from "./fix.ts";
import { commandHelp, isHandwritten, runCommand } from "./commands.ts";
import { clearToolsCache, listTools, runTool, toolHelp } from "./tools.ts";
import { checkRunner, runAgent, wakeReasons, wakeSubject } from "./runner.ts";
import { isInteractive, pairDevice, promptRunner, runnerFromFlags } from "./setup.ts";
import { checkT3, runT3 } from "./t3.ts";

const DISCONNECTED =
  "This machine was disconnected from Repliqo. Run `npx repliqo connect` to pair it again.";
const SHUTDOWN_GRACE_MS = 10_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function apiFromEnv(): string | undefined {
  const fromEnv = process.env.REPLIQO_API_URL;
  return fromEnv ? normalizeApiOrigin(fromEnv) : undefined;
}

function apiOverride(options: CliOptions): string | undefined {
  return options.api ?? apiFromEnv();
}

function resolveDirectory(dir: string): string {
  const resolved = path.resolve(dir);
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${resolved} isn't a directory.`);
  }
  return resolved;
}

/**
 * Where runs happen unless --cwd says: here, except from the home folder or
 * the filesystem root, where the agent could read everything (~/.ssh too).
 */
function defaultRunDirectory(): string {
  const here = process.cwd();
  if (here !== os.homedir() && here !== path.parse(here).root) return here;
  const work = path.join(configDir(), "work");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  return work;
}

function runnerLabel(runner: ConnectConfig["runner"]): string {
  if (runner.kind === "claude") return "Claude Code";
  if (runner.kind === "codex") return "Codex";
  if (runner.kind === "t3") return "T3 Code";
  return `Custom command: ${runner.command ?? ""}`;
}

/** "Pip", "Pip and Bit", "Pip, Bit and Ada". */
function agentNames(pairings: Pairing[]): string {
  const names = pairings.map(({ config }) => config.agent.name);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");
}

/** The agent `--agent` names (its name, id or CLI 0.1 profile), or the only one. */
function pickPairing(pairings: Pairing[], query: string | undefined): Pairing {
  if (query === undefined) {
    if (pairings.length === 1) return pairings[0] as Pairing;
    throw new Error(`This machine runs ${agentNames(pairings)}. Say which with --agent <name>.`);
  }
  const wanted = query.toLowerCase();
  const match = pairings.find(
    ({ file, config }) =>
      config.agent.name.toLowerCase() === wanted ||
      config.agent.id === query ||
      path.basename(file) === `connect.${query}.json`,
  );
  if (!match) {
    throw new Error(`No agent called "${query}" runs on this machine. It runs ${agentNames(pairings)}.`);
  }
  return match;
}

function hasSettings(options: CliOptions): boolean {
  return (
    options.runner !== undefined ||
    options.cwd !== undefined ||
    options.maxRuns !== undefined ||
    options.timeoutMinutes !== undefined
  );
}

/** Applies --runner/--command/--cwd/--max-runs/--timeout to an existing pairing. */
function withSettings(config: ConnectConfig, options: CliOptions): ConnectConfig {
  const runner: ConnectConfig["runner"] =
    options.runner === undefined
      ? config.runner
      : options.runner === "custom"
        ? {
            kind: "custom",
            command:
              options.customCommand ??
              (config.runner.kind === "custom" ? config.runner.command : undefined),
          }
        : { kind: options.runner };
  if (runner.kind === "custom" && !runner.command) {
    throw new Error('Pass the command with --command "<cmd>".');
  }
  const next: ConnectConfig = {
    ...config,
    runner,
    cwd: options.cwd ? resolveDirectory(options.cwd) : config.cwd,
    maxRuns: options.maxRuns ?? config.maxRuns,
    timeoutMinutes: options.timeoutMinutes ?? config.timeoutMinutes,
  };
  return JSON.stringify(next) === JSON.stringify(config) ? config : next;
}

async function pairAndConfigure(options: CliOptions, apiOrigin: string): Promise<ConnectConfig> {
  const cwd = options.cwd ? resolveDirectory(options.cwd) : defaultRunDirectory();
  const preset = runnerFromFlags(options);
  // Fail before pairing, not after the browser approval.
  if (!preset && !isInteractive()) {
    throw new Error(
      options.runner === "custom"
        ? 'Pass the command with --command "<cmd>".'
        : "No terminal to ask in: pass --runner claude, --runner codex, --runner t3 or --command \"<cmd>\".",
    );
  }
  const approval = await pairDevice(apiOrigin, options.openBrowser);
  const runner =
    preset ?? (await promptRunner(approval.agent.name, options.runner === "custom"));
  return {
    apiOrigin,
    token: approval.token,
    device: approval.device,
    agent: approval.agent,
    workspace: approval.workspace,
    mcpUrl: approval.mcpUrl,
    runner,
    cwd,
    maxRuns: options.maxRuns ?? 2,
    timeoutMinutes: options.timeoutMinutes ?? 15,
  };
}

async function connect(options: CliOptions): Promise<number> {
  const dir = configDir();
  if (options.uninstall) {
    console.log(
      uninstallService(dir) ? "✓ Removed the background service." : "No background service was installed.",
    );
    return 0;
  }

  const override = apiOverride(options);
  let pairings = loadPairings(dir);
  let added: Pairing | null = null;
  let changed = false;
  if (pairings.length === 0 || options.add) {
    if (process.env.REPLIQO_SERVICE === "1") {
      // A clean exit keeps launchd / systemd from restarting us in a loop.
      console.log(
        "This machine isn't paired. Run `npx repliqo connect --install` in a terminal to pair it again.",
      );
      return 0;
    }
    const config = await pairAndConfigure(options, override ?? DEFAULT_API_ORIGIN);
    // Pairing an agent this machine already runs replaces its old device.
    const previous = pairings.find(
      (pairing) =>
        pairing.config.agent.id === config.agent.id && pairing.config.apiOrigin === config.apiOrigin,
    );
    const file =
      previous?.file ??
      newPairingFile(
        dir,
        pairings.map((pairing) => pairing.file),
        config.agent.name,
      );
    saveConfig(file, config);
    if (previous) {
      await deleteDevice(previous.config.apiOrigin, previous.config.token).catch(() => {});
    }
    added = { file, config };
    pairings = [...pairings.filter((pairing) => pairing !== previous), added];
    changed = true;
  } else if (hasSettings(options)) {
    const target = pickPairing(pairings, options.agent);
    const updated = withSettings(target.config, options);
    if (updated !== target.config) {
      saveConfig(target.file, updated);
      pairings = pairings.map((pairing) =>
        pairing === target ? { file: target.file, config: updated } : pairing,
      );
      changed = true;
      console.log(`  ✓ Saved for ${updated.agent.name}: ${runnerLabel(updated.runner)} in ${updated.cwd}`);
    }
  }
  if (override) {
    pairings = pairings.map(({ file, config }) => ({ file, config: { ...config, apiOrigin: override } }));
  }

  // A running service picks up a new agent or setting by restarting, rather
  // than this terminal taking its connections over.
  const restartService = changed && isServiceInstalled(dir) && process.env.REPLIQO_SERVICE !== "1";
  if (options.install || restartService) {
    const result = await installService({ configDir: dir });
    const device = (added ?? (pairings[0] as Pairing)).config.device.name;
    const single = pairings.length === 1 ? (pairings[0] as Pairing).config : null;
    console.log(
      single
        ? `  ✓ ${single.agent.name} now listens in the background on ${device}. Runs happen in ${single.cwd}.`
        : `  ✓ ${agentNames(pairings)} now listen in the background on ${device}, in one process.`,
    );
    console.log(`    Logs: ${result.logFile}`);
    if (result.replaced > 0) {
      console.log(`    Replaced ${result.replaced} older per-agent service(s) with this one.`);
    }
    if (result.carried.length) {
      console.log(`    Copied from this shell into the service: ${result.carried.join(", ")}`);
    }
    if (result.note) console.log(`    ${result.note}`);
    return 0;
  }
  return listen(pairings, options.verbose, added?.config.agent.id ?? null);
}

type Listener = {
  pairing: Pairing;
  relay: Relay;
  queue: RunQueue;
  /** Aborts this agent's runs. */
  runs: AbortController;
  log: (kind: string, text: string) => void;
};

/** One agent's socket and run queue. A machine running several agents has one of these each. */
function startListener(
  pairing: Pairing,
  options: { verbose: boolean; labelled: boolean; justPaired: boolean },
): Listener {
  const { config } = pairing;
  const runs = new AbortController();
  const log = (kind: string, text: string) =>
    logEvent(kind, options.labelled ? `${config.agent.name}  ${text}` : text);
  let greeted = false;

  async function runWake(wake: Wake): Promise<void> {
    relay.send({ type: "run", deliveryId: wake.deliveryId, state: "started" });
    // Fix mode is Claude Code only; the server only offers it to such machines.
    const fix = Boolean(wake.fix) && config.runner.kind === "claude";
    log("run", `${config.runner.kind}  started${fix ? " (pull request)" : ""}`);
    const startedAt = Date.now();
    const outcome = fix
      ? await runFixWake(config, wake, { verbose: options.verbose, signal: runs.signal, log })
      : config.runner.kind === "t3"
        ? await runT3(config, wake, {
            verbose: options.verbose,
            signal: runs.signal,
            threadsFile: path.join(path.dirname(pairing.file), "t3-threads.json"),
          })
        : await runAgent(config, wake, { verbose: options.verbose, signal: runs.signal });
    if (outcome.ok) {
      relay.send({ type: "run", deliveryId: wake.deliveryId, state: "finished" });
      log("done", `${outcome.summary ?? "finished"}  ${formatDuration(Date.now() - startedAt)}`);
    } else {
      relay.send({
        type: "run",
        deliveryId: wake.deliveryId,
        state: "failed",
        error: outcome.error.slice(0, 200),
      });
      log("fail", outcome.error);
    }
  }

  // A superseded wake is "finished" at once so the server clears it.
  const queue = new RunQueue(config.maxRuns, runWake, (wake) =>
    relay.send({ type: "run", deliveryId: wake.deliveryId, state: "finished" }),
  );

  const relay = startRelay({
    apiOrigin: config.apiOrigin,
    token: config.token,
    runner: config.runner.kind,
    verbose: options.verbose,
    log,
    onMessage(message) {
      if (message.type === "hello") {
        const agent = message.agent?.name ?? config.agent.name;
        const device = message.device?.name ?? config.device.name;
        if (greeted) {
          log("online", "Reconnected.");
        } else if (options.justPaired) {
          console.log(`  ✓ ${agent} is listening on ${device}. Runs happen in ${config.cwd}.`);
          console.log("    Keep it running after you close this terminal: npx repliqo connect --install");
        } else {
          console.log(`✓ ${agent} is listening on ${device}`);
        }
        greeted = true;
      } else if (message.type === "test") {
        // A test only proves the relay reaches this machine; say what else was checked.
        const { kind } = config.runner;
        void (kind === "t3" ? checkT3(config.cwd) : checkRunner(kind)).then((check) =>
          log(check.ok ? "test" : "fail", `Test reached this machine. ${check.text}`),
        );
      } else if (message.type === "wake") {
        const { payload } = message;
        log("wake", `"${wakeSubject(payload) ?? "(no subject)"}"  ${wakeReasons(payload).join(", ")}`);
        // The whole wake: model, effort and fix ride along with it.
        queue.add(message);
      }
    },
  });

  return { pairing, relay, queue, runs, log };
}

/** Waits for this agent's socket to end (or a signal), then winds its runs down. */
async function stopListener(
  listener: Listener,
  signalled: Promise<"signal">,
  labelled: boolean,
): Promise<RelayEnd | "signal"> {
  const { pairing, queue, relay, runs } = listener;
  const end = await Promise.race([relay.done, signalled]);
  if (end === "revoked") runs.abort(); // the token no longer works

  for (const wake of queue.stop()) {
    relay.send({
      type: "run",
      deliveryId: wake.deliveryId,
      state: "failed",
      error: "The machine stopped listening before the run started.",
    });
  }
  if (queue.runningCount > 0) {
    const finished = await Promise.race([
      queue.idle().then(() => true),
      sleep(SHUTDOWN_GRACE_MS).then(() => false),
    ]);
    if (!finished) {
      runs.abort();
      await Promise.race([queue.idle(), sleep(6_000)]);
    }
  }
  relay.stop();

  if (end === "revoked") {
    // Re-pairing this agent may already have written a new token to the file.
    let saved: ConnectConfig | null = null;
    try {
      saved = loadConfig(pairing.file);
    } catch {
      // damaged: leave it for the user
    }
    if (saved?.token === pairing.config.token) deleteConfig(pairing.file);
    if (labelled) listener.log("off", "Disconnected from Repliqo, so this machine stopped running it.");
  } else if (end === "replaced") {
    console.log(
      labelled
        ? `Another \`repliqo connect\` took over ${pairing.config.agent.name}, so this one stopped running it.`
        : "Another `repliqo connect` for this machine took over the connection, so this one stopped.",
    );
  }
  return end;
}

async function listen(
  pairings: Pairing[],
  verbose: boolean,
  addedAgentId: string | null,
): Promise<number> {
  const labelled = pairings.length > 1;
  const listeners = pairings.map((pairing) =>
    startListener(pairing, { verbose, labelled, justPaired: pairing.config.agent.id === addedAgentId }),
  );

  const signalled = new Promise<"signal">((resolve) => {
    const onSignal = () => {
      for (const signal of SIGNALS) process.off(signal, onSignal);
      // A second Ctrl+C stops the runs at once.
      for (const signal of SIGNALS) {
        process.once(signal, () => {
          for (const listener of listeners) listener.runs.abort();
          process.exit(130);
        });
      }
      const running = listeners.reduce((sum, listener) => sum + listener.queue.runningCount, 0);
      if (running > 0) {
        console.log(
          `Stopping… letting ${running} run(s) finish for up to 10s. Press Ctrl+C again to stop now.`,
        );
      }
      resolve("signal");
    };
    for (const signal of SIGNALS) process.on(signal, onSignal);
  });

  const ends = await Promise.all(
    listeners.map((listener) => stopListener(listener, signalled, labelled)),
  );
  if (ends.every((end) => end === "revoked")) {
    console.error(DISCONNECTED);
    return 1;
  }
  return 0;
}

function status(): number {
  const dir = configDir();
  const pairings = loadPairings(dir);
  const installed = isServiceInstalled(dir);
  const service = installed
    ? `installed (logs: ${logFile(dir)})`
    : "not installed (npx repliqo connect --install)";
  if (pairings.length === 0) {
    console.log("This machine isn't paired. Run `npx repliqo connect` to pair it.");
    if (installed) console.log(`Background  ${service}`);
    return 1;
  }
  for (const { file, config } of pairings) {
    const rows: [string, string][] = [
      ["Agent", config.agent.name],
      ["Workspace", `${config.workspace.name} (${config.workspace.slug})`],
      ["Device", config.device.name],
      ["Runner", runnerLabel(config.runner)],
      ["Runs in", config.cwd],
      ["Limits", `${config.maxRuns} at once, ${config.timeoutMinutes} min timeout`],
    ];
    if (config.apiOrigin !== DEFAULT_API_ORIGIN) rows.push(["API", config.apiOrigin]);
    rows.push(["Config", file]);
    for (const [label, value] of rows) console.log(`${label.padEnd(10)}  ${value}`);
    console.log("");
  }
  console.log(`${"Background".padEnd(10)}  ${service}`);
  return 0;
}

/** `connect --disconnect` (CLI 0.3's `logout`): disconnect this machine's agents and delete their config. */
async function disconnect(options: CliOptions): Promise<number> {
  const dir = configDir();
  const pairings = loadPairings(dir);
  if (pairings.length === 0) {
    console.log(
      uninstallService(dir)
        ? "Removed the background service. This machine wasn't paired."
        : "This machine isn't paired.",
    );
    return 0;
  }
  // One agent with --agent; the others keep running (the service drops a revoked agent itself).
  const targets = options.agent === undefined ? pairings : [pickPairing(pairings, options.agent)];
  if (targets.length === pairings.length && uninstallService(dir)) {
    console.log("✓ Removed the background service.");
  }
  let failed = false;
  for (const { file, config } of targets) {
    try {
      await deleteDevice(apiOverride(options) ?? config.apiOrigin, config.token);
      console.log(`✓ Disconnected ${config.device.name} from ${config.agent.name}.`);
    } catch (error) {
      failed = true;
      console.error(
        `${(error as Error).message} Deleted the local pairing anyway; also disconnect ${config.device.name} under Settings → Agents in Repliqo.`,
      );
    }
    deleteConfig(file);
  }
  return failed ? 1 : 0;
}

/**
 * Signs the CLI out (Plan 48). On a machine with Connect pairings and no CLI
 * sign-in it still disconnects the machine, as `logout` did before 0.4.
 */
async function logout(options: CliOptions): Promise<number> {
  if (options.agent !== undefined) return disconnect(options);
  const dir = configDir();
  const pairings = loadPairings(dir);
  if (signOut(dir)) {
    console.log("✓ Signed the CLI out on this machine.");
    if (pairings.length > 0) {
      console.log(
        `This machine still runs ${agentNames(pairings)}. To disconnect it: npx repliqo connect --disconnect`,
      );
    }
    return 0;
  }
  if (pairings.length > 0) {
    const code = await disconnect(options);
    console.log("(`npx repliqo connect --disconnect` is the new way to write this.)");
    return code;
  }
  console.log("The CLI isn't signed in.");
  return disconnect(options);
}

async function main(argv: string[]): Promise<number> {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22 || typeof WebSocket === "undefined") {
    console.error(`The Repliqo CLI needs Node.js 22 or newer (this is ${process.version}).`);
    return 1;
  }
  const api = (flag: string | undefined) => (flag ? normalizeApiOrigin(flag) : (apiFromEnv() ?? DEFAULT_API_ORIGIN));
  const first = argv[0];
  if (first && isHandwritten(first)) return runCommand(configDir(), api, first, argv.slice(1));
  // Anything else that isn't a built-in command or a flag is a Repliqo tool.
  if (first && !first.startsWith("-") && !COMMANDS.some((command) => command === first)) {
    return runTool(configDir(), api, argv);
  }
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    console.error(`${(error as Error).message}\nRun \`npx repliqo --help\` for usage.`);
    return 2;
  }
  switch (options.command) {
    case "help":
      if (options.target && isHandwritten(options.target)) {
        console.log(commandHelp(options.target));
        return 0;
      }
      if (options.target) return toolHelp(configDir(), apiOverride(options) ?? DEFAULT_API_ORIGIN, options.target);
      console.log(HELP);
      return 0;
    case "version":
      console.log(CLI_VERSION);
      return 0;
    case "connect":
      return options.disconnect ? disconnect(options) : connect(options);
    case "status":
      return status();
    case "logout":
      return logout(options);
    case "login": {
      const code = await login(configDir(), apiOverride(options) ?? DEFAULT_API_ORIGIN, options.openBrowser);
      clearToolsCache(configDir()); // a new consent can change which tools there are
      return code;
    }
    case "tools":
      return listTools(configDir(), apiOverride(options) ?? DEFAULT_API_ORIGIN, options.target, options.json);
    case "whoami":
      return whoami(configDir(), apiOverride(options) ?? DEFAULT_API_ORIGIN);
    case "workspace":
      return workspace(configDir(), apiOverride(options) ?? DEFAULT_API_ORIGIN, options.target);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    const showStack = process.argv.includes("--verbose") && !(error instanceof ApiError);
    console.error(
      error instanceof Error ? ((showStack && error.stack) || error.message) : String(error),
    );
    process.exit(
      error instanceof UsageError ? 2 : error instanceof NotSignedInError ? 3 : error instanceof NetworkError ? 4 : 1,
    );
  },
);
