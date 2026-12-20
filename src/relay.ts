import { ApiError, getTicket } from "./api.ts";
import type { Named, RunnerKind, Workspace } from "./config.ts";
import { logEvent } from "./log.ts";
import type { Wake } from "./queue.ts";

const PING_EVERY_MS = 30_000;
const SILENCE_LIMIT_MS = 75_000;
const STABLE_AFTER_MS = 60_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const OUTBOX_LIMIT = 100;

export type ServerMessage =
  | { type: "hello"; device: Named | null; agent: Named | null; workspace: Workspace | null }
  | ({ type: "wake" } & Wake)
  | { type: "test"; deliveryId: string }
  | { type: "revoked" };

export type DeviceMessage =
  | { type: "ack"; deliveryId: string }
  | {
      type: "run";
      deliveryId: string;
      state: "started" | "finished" | "failed";
      error?: string;
    };

/** Why the relay stopped for good. Anything else is reconnected. */
export type RelayEnd = "stopped" | "revoked" | "replaced";

export type Relay = {
  send(message: DeviceMessage): void;
  stop(): void;
  done: Promise<RelayEnd>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function asNamed(value: unknown): Named | null {
  const record = asRecord(value);
  return typeof record?.id === "string" && typeof record.name === "string"
    ? { id: record.id, name: record.name }
    : null;
}

/** Pure: a validated server message, or null for anything unknown or malformed. */
export function parseServerMessage(text: string): ServerMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const message = asRecord(value);
  switch (message?.type) {
    case "hello": {
      const workspace = asNamed(message.workspace);
      const slug = asRecord(message.workspace)?.slug;
      return {
        type: "hello",
        device: asNamed(message.device),
        agent: asNamed(message.agent),
        workspace: workspace ? { ...workspace, slug: typeof slug === "string" ? slug : "" } : null,
      };
    }
    case "wake": {
      if (
        typeof message.deliveryId !== "string" ||
        typeof message.conversationId !== "string" ||
        typeof message.prompt !== "string"
      ) {
        return null;
      }
      const fixPrompt = asRecord(message.fix)?.prompt;
      return {
        type: "wake",
        deliveryId: message.deliveryId,
        conversationId: message.conversationId,
        prompt: message.prompt,
        payload: message.payload ?? null,
        ...(typeof message.model === "string" && message.model ? { model: message.model } : {}),
        ...(typeof message.effort === "string" && message.effort ? { effort: message.effort } : {}),
        ...(typeof fixPrompt === "string" && fixPrompt ? { fix: { prompt: fixPrompt } } : {}),
      };
    }
    case "test":
      return typeof message.deliveryId === "string"
        ? { type: "test", deliveryId: message.deliveryId }
        : null;
    case "revoked":
      return { type: "revoked" };
    default:
      return null;
  }
}

/** Exponential backoff (1 s doubling to a 60 s cap) with jitter in [50%, 100%]. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 16));
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

/**
 * Keeps one outbound WebSocket to Repliqo: a fresh ticket per connection, a text
 * "ping" every 30 s, reconnect after 75 s of silence, backoff between attempts.
 * Wakes and tests are acked here, before the caller sees them.
 */
export function startRelay(options: {
  apiOrigin: string;
  token: string;
  runner: RunnerKind;
  verbose: boolean;
  /** Writes one event line; labels it with the agent when a machine runs several. */
  log?: (kind: string, text: string) => void;
  onMessage: (message: ServerMessage) => void;
}): Relay {
  const log = options.log ?? logEvent;
  let stopped = false;
  let socket: WebSocket | null = null;
  let closeCurrent: (() => void) | null = null;
  let cancelSleep: (() => void) | null = null;
  // Run states outlive a dropped connection; acks don't (the server re-sends on reconnect).
  const outbox: DeviceMessage[] = [];

  // One "offline" line per outage (every attempt with --verbose); reset when a socket opens.
  let reportedOutage = false;

  const debug = (text: string) => {
    if (options.verbose) log("debug", text);
  };

  const reportOffline = (text: string) => {
    if (!reportedOutage || options.verbose) log("offline", text);
    reportedOutage = true;
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      cancelSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const send = (message: DeviceMessage) => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    } else if (message.type === "run") {
      outbox.push(message);
      if (outbox.length > OUTBOX_LIMIT) outbox.shift();
    }
  };

  /** One connection's lifetime. `end` is set when we must not reconnect. */
  const connectOnce = (url: string) =>
    new Promise<{ end: RelayEnd | null; upMs: number; code: number }>((resolve) => {
      const ws = new WebSocket(url);
      let openedAt: number | null = null;
      let lastHeard = Date.now();
      let settled = false;
      let ping: NodeJS.Timeout | undefined;

      const finish = (code: number, end: RelayEnd | null) => {
        if (settled) return;
        settled = true;
        clearInterval(ping);
        clearInterval(watchdog);
        socket = null;
        closeCurrent = null;
        try {
          ws.close();
        } catch {
          // already closing
        }
        const upMs = openedAt === null ? 0 : Date.now() - openedAt;
        resolve({ end: stopped ? "stopped" : end, upMs, code });
      };

      // Also covers a connect that never completes.
      const watchdog = setInterval(() => {
        if (Date.now() - lastHeard > SILENCE_LIMIT_MS) {
          debug("No word from Repliqo for 75 s, reconnecting.");
          finish(1006, null);
        }
      }, 5_000);
      closeCurrent = () => finish(1000, "stopped");
      socket = ws;

      ws.addEventListener("open", () => {
        openedAt = Date.now();
        lastHeard = openedAt;
        reportedOutage = false;
        debug("Connected.");
        for (const message of outbox.splice(0)) ws.send(JSON.stringify(message));
        ping = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send("ping");
        }, PING_EVERY_MS);
      });
      ws.addEventListener("message", (event) => {
        lastHeard = Date.now();
        if (typeof event.data !== "string" || event.data === "pong") return;
        if (event.data === "ping") {
          ws.send("pong");
          return;
        }
        const message = parseServerMessage(event.data);
        if (!message) {
          debug("Ignored an unknown message.");
          return;
        }
        if (message.type === "revoked") {
          finish(4003, "revoked");
          return;
        }
        if (message.type === "wake" || message.type === "test") {
          ws.send(JSON.stringify({ type: "ack", deliveryId: message.deliveryId }));
        }
        options.onMessage(message);
      });
      ws.addEventListener("close", (event) => {
        debug(`Connection closed (${event.code}).`);
        finish(
          event.code,
          event.code === 4003 ? "revoked" : event.code === 4001 ? "replaced" : null,
        );
      });
      // An "error" event is always followed by "close".
      ws.addEventListener("error", () => {});
    });

  const loop = async (): Promise<RelayEnd> => {
    let attempt = 0;
    while (!stopped) {
      let ticket;
      try {
        ticket = await getTicket(options.apiOrigin, options.token, options.runner);
      } catch (error) {
        if (stopped) break;
        const delay = backoffDelay(attempt++);
        const reason = error instanceof ApiError ? error.message : "Couldn't get a ticket.";
        reportOffline(`${reason} Retrying in ${Math.ceil(delay / 1000)}s.`);
        await sleep(delay);
        continue;
      }
      if (stopped) break;
      if (ticket.kind === "revoked") return "revoked";

      const result = await connectOnce(ticket.wsUrl);
      if (result.end) return result.end;
      if (result.upMs >= STABLE_AFTER_MS) attempt = 0;
      const delay = backoffDelay(attempt++);
      reportOffline(
        result.upMs > 0
          ? "Lost the connection to Repliqo. Reconnecting…"
          : `Couldn't open the connection to Repliqo (${result.code}). Retrying in ${Math.ceil(delay / 1000)}s.`,
      );
      await sleep(delay);
    }
    return "stopped";
  };

  return {
    send,
    stop() {
      stopped = true;
      closeCurrent?.();
      cancelSleep?.();
    },
    done: loop(),
  };
}
