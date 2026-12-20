import { version } from "../package.json" with { type: "json" };
import type { Named, RunnerKind, Workspace } from "./config.ts";

export const CLI_VERSION: string = version;

/** An error whose message is fit to show the user as is. */
export class ApiError extends Error {}

/** Not signed in, or the sign-in expired or isn't allowed: exit code 3. */
export class NotSignedInError extends ApiError {}

/** Bad flags or arguments: exit code 2. */
export class UsageError extends ApiError {}

/** Repliqo couldn't be reached: exit code 4. */
export class NetworkError extends ApiError {}

/** fetch with the CLI's User-Agent and a timeout; a failed connection is a NetworkError. */
export async function send(url: string, init: RequestInit & { headers?: Record<string, string> }): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: { "User-Agent": `repliqo-cli/${CLI_VERSION}`, ...init.headers },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new NetworkError(
      `Can't reach Repliqo at ${new URL(url).origin}. Check your internet connection and try again.`,
    );
  }
}

export type Platform = "macos" | "linux" | "windows";

export type Pairing = {
  pairingId: string;
  userCode: string;
  pollSecret: string;
  verifyUrl: string;
  expiresIn: number;
  interval: number;
};

export type Approval = {
  token: string;
  device: Named;
  agent: Named;
  workspace: Workspace;
  mcpUrl: string;
};

export type PollResult =
  | { status: "pending" | "denied" | "expired" }
  | ({ status: "approved" } & Approval);

export type TicketResult =
  | { kind: "ok"; ticket: string; wsUrl: string }
  | { kind: "revoked" };

type Json = Record<string, unknown>;

async function request(
  apiOrigin: string,
  method: "POST" | "DELETE",
  pathname: string,
  options: { token?: string; body?: Json },
): Promise<Response> {
  const headers: Record<string, string> = {
    "User-Agent": `repliqo-cli/${CLI_VERSION}`,
    Accept: "application/json",
  };
  if (options.body) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  try {
    return await fetch(`${apiOrigin}${pathname}`, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ApiError(
      `Can't reach Repliqo at ${apiOrigin}. Check your internet connection and try again.`,
    );
  }
}

async function readJson(response: Response): Promise<Json | null> {
  try {
    const value: unknown = await response.json();
    return typeof value === "object" && value !== null ? (value as Json) : null;
  } catch {
    return null;
  }
}

function asNamed(value: unknown): Named | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, name } = value as Json;
  return typeof id === "string" && typeof name === "string" ? { id, name } : null;
}

export async function createPairing(
  apiOrigin: string,
  input: { deviceName: string; platform: Platform },
): Promise<Pairing> {
  const response = await request(apiOrigin, "POST", "/v1/connect/pairings", {
    body: { ...input, cliVersion: CLI_VERSION },
  });
  if (response.status === 429) {
    throw new ApiError(
      "Too many pairing attempts from this network. Wait a few minutes and try again.",
    );
  }
  if (!response.ok) {
    throw new ApiError(`Repliqo couldn't start pairing (HTTP ${response.status}).`);
  }
  const body = await readJson(response);
  if (
    !body ||
    typeof body.pairingId !== "string" ||
    typeof body.userCode !== "string" ||
    typeof body.pollSecret !== "string" ||
    typeof body.verifyUrl !== "string" ||
    typeof body.expiresIn !== "number" ||
    typeof body.interval !== "number"
  ) {
    throw new ApiError("Repliqo sent an unexpected pairing response.");
  }
  return {
    pairingId: body.pairingId,
    userCode: body.userCode,
    pollSecret: body.pollSecret,
    verifyUrl: body.verifyUrl,
    expiresIn: body.expiresIn,
    interval: body.interval,
  };
}

/** Throws ApiError on network or server trouble; the caller keeps polling until expiry. */
export async function pollPairing(
  apiOrigin: string,
  pairing: Pick<Pairing, "pairingId" | "pollSecret">,
): Promise<PollResult> {
  const response = await request(
    apiOrigin,
    "POST",
    `/v1/connect/pairings/${encodeURIComponent(pairing.pairingId)}/poll`,
    { body: { pollSecret: pairing.pollSecret } },
  );
  if (response.status === 404) return { status: "expired" };
  if (!response.ok) {
    throw new ApiError(`Repliqo answered the pairing check with HTTP ${response.status}.`);
  }
  const body = await readJson(response);
  const status = body?.status;
  if (status === "pending" || status === "denied" || status === "expired") return { status };
  if (status === "approved" && body) {
    const device = asNamed(body.device);
    const agent = asNamed(body.agent);
    const workspace = asNamed(body.workspace);
    const slug = (body.workspace as Json | undefined)?.slug;
    if (
      typeof body.token === "string" &&
      typeof body.mcpUrl === "string" &&
      device &&
      agent &&
      workspace &&
      typeof slug === "string"
    ) {
      return {
        status,
        token: body.token,
        mcpUrl: body.mcpUrl,
        device,
        agent,
        workspace: { ...workspace, slug },
      };
    }
  }
  throw new ApiError("Repliqo sent an unexpected pairing response.");
}

/** A short-lived socket ticket. Throws ApiError for anything worth retrying. */
export async function getTicket(
  apiOrigin: string,
  token: string,
  runner: RunnerKind,
): Promise<TicketResult> {
  const response = await request(apiOrigin, "POST", "/v1/connect/ticket", {
    token,
    body: { cliVersion: CLI_VERSION, runner },
  });
  const body = await readJson(response);
  if (
    response.status === 401 &&
    (body?.error === "revoked" || body?.error === "invalid_token")
  ) {
    return { kind: "revoked" };
  }
  if (!response.ok) {
    throw new ApiError(`Repliqo answered with HTTP ${response.status}.`);
  }
  if (typeof body?.ticket !== "string" || typeof body.wsUrl !== "string") {
    throw new ApiError("Repliqo sent an unexpected ticket response.");
  }
  // wsUrl should be absolute; resolve a relative one against the API origin just in case.
  const url = new URL(body.wsUrl, apiOrigin);
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  return { kind: "ok", ticket: body.ticket, wsUrl: url.toString() };
}

/** Revokes this device. A token that's already invalid counts as done. */
export async function deleteDevice(apiOrigin: string, token: string): Promise<void> {
  const response = await request(apiOrigin, "DELETE", "/v1/connect/device", { token });
  if (response.ok || response.status === 401 || response.status === 404) return;
  throw new ApiError(`Repliqo couldn't disconnect this machine (HTTP ${response.status}).`);
}
