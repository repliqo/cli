import { parseArgs } from "node:util";
import { isRunnerKind, normalizeApiOrigin, type RunnerKind } from "./config.ts";

export type CliOptions = {
  command: "connect" | "status" | "logout" | "help" | "version";
  add: boolean;
  install: boolean;
  uninstall: boolean;
  openBrowser: boolean;
  verbose: boolean;
  runner?: RunnerKind;
  customCommand?: string;
  cwd?: string;
  maxRuns?: number;
  timeoutMinutes?: number;
  agent?: string;
  api?: string;
};

export const HELP = `Run your Repliqo agent on your own machine.

Usage
  npx repliqo connect              Listen for wakes for every agent paired here (pairs one first)
  npx repliqo connect --add        Pair another agent; one process runs them all
  npx repliqo connect --install    Keep listening in the background (launchd / systemd)
  npx repliqo connect --uninstall  Remove the background service
  npx repliqo status               Show the agents this machine runs
  npx repliqo logout               Disconnect this machine and delete its config

Options
  --agent <name>                   Which agent the options below or logout apply to
  --runner <claude|codex|custom>   Agent CLI to run on each wake (asked on first pairing)
  --command "<cmd>"                Shell command for the custom runner (implies --runner custom)
  --cwd <dir>                      Directory runs happen in (default: where you paired)
  --max-runs <n>                   Runs at once, one per conversation (default 2)
  --timeout <minutes>              Stop a run after this long (default 15)
  --no-browser                     Don't open the pairing page automatically
  --api <url>                      Repliqo API origin (or REPLIQO_API_URL)
  --verbose                        Print agent stderr and connection details
  -v, --version                    Print the version
  -h, --help                       Print this help
`;

const COMMANDS = ["connect", "status", "logout"] as const;

function positiveInteger(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} needs a whole number of at least 1, got "${value}".`);
  }
  return parsed;
}

/** Throws an Error with a readable message on bad input. */
export function parseCliArgs(argv: string[]): CliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        add: { type: "boolean" },
        agent: { type: "string" },
        install: { type: "boolean" },
        uninstall: { type: "boolean" },
        "no-browser": { type: "boolean" },
        verbose: { type: "boolean" },
        runner: { type: "string" },
        command: { type: "string" },
        cwd: { type: "string" },
        "max-runs": { type: "string" },
        timeout: { type: "string" },
        profile: { type: "string" },
        api: { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    // Node's message for an unknown option rambles on about "--"; keep the first clause.
    const message = (error as Error).message.split("\n")[0] ?? "Invalid arguments.";
    const unknown = /^Unknown option '[^']+'/.exec(message);
    throw new Error(unknown ? `${unknown[0]}.` : message);
  }
  const { values, positionals } = parsed;

  if (positionals.length > 1) {
    throw new Error(`Unexpected argument "${positionals[1]}".`);
  }
  const name = positionals[0];
  if (name !== undefined && !COMMANDS.some((command) => command === name)) {
    throw new Error(`Unknown command "${name}".`);
  }
  const command: CliOptions["command"] = values.help
    ? "help"
    : values.version
      ? "version"
      : ((name as CliOptions["command"] | undefined) ?? "help");

  if (values.runner !== undefined && !isRunnerKind(values.runner)) {
    throw new Error(`--runner must be claude, codex or custom, got "${values.runner}".`);
  }
  const customCommand = values.command?.trim();
  if (values.command !== undefined && !customCommand) {
    throw new Error("--command can't be empty.");
  }
  const runner = values.runner ?? (customCommand ? "custom" : undefined);
  if (customCommand && runner !== "custom") {
    throw new Error("--command only works with --runner custom.");
  }
  if (values.install && values.uninstall) {
    throw new Error("Use either --install or --uninstall, not both.");
  }
  // --profile is CLI 0.1's name for a pairing; it still picks that agent.
  const agent = (values.agent ?? values.profile)?.trim();
  if ((values.agent ?? values.profile) !== undefined && !agent) {
    throw new Error("--agent can't be empty.");
  }
  if (values.cwd !== undefined && !values.cwd.trim()) {
    throw new Error("--cwd can't be empty.");
  }

  return {
    command,
    add: values.add ?? false,
    install: values.install ?? false,
    uninstall: values.uninstall ?? false,
    openBrowser: !values["no-browser"],
    verbose: values.verbose ?? false,
    runner,
    customCommand,
    cwd: values.cwd,
    maxRuns: positiveInteger("--max-runs", values["max-runs"]),
    timeoutMinutes: positiveInteger("--timeout", values.timeout),
    agent,
    api: values.api === undefined ? undefined : normalizeApiOrigin(values.api),
  };
}
