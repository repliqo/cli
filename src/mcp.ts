import { ApiError, NotSignedInError, send } from "./api.ts";
import { accessToken, authFile, loadAuth, type AuthState } from "./auth.ts";

/**
 * Repliqo's MCP server over plain JSON-RPC (Plan 48). `/mcp` is stateless
 * streamable HTTP with JSON responses: one POST per call, no session, no SDK.
 */

/** Who the CLI acts as: the signed-in OAuth client's agent, or an API key's agent. */
export type Credential =
  | { kind: "apiKey"; apiOrigin: string; key: string }
  | { kind: "oauth"; file: string; state: AuthState };

export type ToolResult = {
  text: string;
  structured: Record<string, unknown> | null;
  isError: boolean;
};

type Json = Record<string, unknown>;

/** REPLIQO_API_KEY wins over a saved sign-in, so scripts never pick up a person's login by accident. */
export function resolveCredential(
  dir: string,
  apiOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): Credential {
  const key = env.REPLIQO_API_KEY?.trim();
  if (key) return { kind: "apiKey", apiOrigin, key };
  const file = authFile(dir);
  const state = loadAuth(file);
  if (!state?.session) {
    throw new NotSignedInError(
      "Not signed in. Run `npx repliqo login`, or set REPLIQO_API_KEY to a workspace API key.",
    );
  }
  return { kind: "oauth", file, state };
}

function originOf(credential: Credential): string {
  return credential.kind === "apiKey" ? credential.apiOrigin : credential.state.apiOrigin;
}

async function bearer(credential: Credential, force: boolean): Promise<string> {
  return credential.kind === "apiKey"
    ? credential.key
    : accessToken(credential.file, credential.state, force);
}

/** A JSON-RPC body, from a JSON response or the first `data:` line of an event stream. */
async function readRpc(response: Response): Promise<Json | null> {
  const text = await response.text();
  const json = (response.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
    : text;
  try {
    const value: unknown = JSON.parse(json ?? "");
    return typeof value === "object" && value !== null ? (value as Json) : null;
  } catch {
    return null;
  }
}

export async function mcpRequest(credential: Credential, method: string, params: Json = {}): Promise<Json> {
  const post = async (force: boolean) =>
    send(`${originOf(credential)}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await bearer(credential, force)}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  let response = await post(false);
  // An access token can be revoked or expire early: refresh once and retry.
  if (response.status === 401 && credential.kind === "oauth") response = await post(true);
  if (response.status === 401) {
    throw new NotSignedInError(
      credential.kind === "apiKey"
        ? "Repliqo didn't accept REPLIQO_API_KEY. Check the key, or create a new one under Settings → Agents → Connect an agent → API key."
        : "Repliqo didn't accept the CLI's sign-in. Run `npx repliqo login` again.",
    );
  }
  if (response.status === 403) {
    const body = await readRpc(response);
    const message = typeof body?.message === "string" ? body.message : "Repliqo refused this request.";
    throw new NotSignedInError(message);
  }
  if (response.status === 429) {
    throw new ApiError("Repliqo is rate limiting this sign-in. Wait 30 seconds and try again.");
  }
  const body = await readRpc(response);
  const error = body?.error as Json | undefined;
  if (error) {
    throw new ApiError(typeof error.message === "string" ? error.message : `${method} failed.`);
  }
  if (!response.ok || !body || typeof body.result !== "object" || body.result === null) {
    throw new ApiError(`Repliqo answered ${method} with HTTP ${response.status}.`);
  }
  return body.result as Json;
}

export async function callTool(
  credential: Credential,
  name: string,
  args: Json = {},
): Promise<ToolResult> {
  const result = await mcpRequest(credential, "tools/call", { name, arguments: args });
  const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
  const text = content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n");
  const structured =
    typeof result.structuredContent === "object" && result.structuredContent !== null
      ? (result.structuredContent as Json)
      : null;
  return { text, structured, isError: result.isError === true };
}

/** Calls a tool and returns its structured result; a tool error becomes an ApiError with the tool's message. */
export async function callToolJson(credential: Credential, name: string, args: Json = {}): Promise<Json> {
  const result = await callTool(credential, name, args);
  if (result.isError) throw new ApiError(result.text || `${name} failed.`);
  if (result.structured) return result.structured;
  try {
    return JSON.parse(result.text) as Json;
  } catch {
    throw new ApiError(`${name} didn't return JSON.`);
  }
}
