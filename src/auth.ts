import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { ApiError, CLI_VERSION, NotSignedInError, send } from "./api.ts";
import { writePrivateJson, type Workspace } from "./config.ts";

/**
 * `repliqo login` (Plan 48): OAuth 2.1 with PKCE against Repliqo's MCP
 * authorization server, as a public client registered once per machine.
 *
 * The server makes every MCP sign-in an agent, keyed on the OAuth client
 * (Plan 38). So the client is registered once and kept, even across logout,
 * with fixed loopback ports: Better Auth matches redirect URIs exactly, and a
 * new client on every login would create a new agent each time.
 */
export const CALLBACK_PORTS = [53480, 53481, 53482, 53483, 53484] as const;

const CLIENT_NAME = "Repliqo CLI";
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** Refresh this long before the access token runs out. */
const REFRESH_MARGIN_MS = 60_000;

export type OAuthSession = {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
  user: { name: string; email: string } | null;
};

export type AuthState = {
  apiOrigin: string;
  tokenEndpoint: string;
  clientId: string;
  session: OAuthSession | null;
  workspace: Workspace | null;
};

type Metadata = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  scopes: string[];
};

type Json = Record<string, unknown>;

export function authFile(dir: string): string {
  return path.join(dir, "auth.json");
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isSession(value: unknown): value is OAuthSession {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Json;
  const user = record.user as Json | null | undefined;
  return (
    isString(record.accessToken) &&
    isString(record.refreshToken) &&
    typeof record.expiresAt === "number" &&
    Array.isArray(record.scopes) &&
    record.scopes.every(isString) &&
    (user === null || (isString(user?.name) && isString(user?.email)))
  );
}

function isWorkspace(value: unknown): value is Workspace {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Json;
  return isString(record.id) && isString(record.name) && isString(record.slug);
}

/** The saved sign-in, or null when there is none. */
export function loadAuth(file: string): AuthState | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let value: Json | null = null;
  try {
    value = JSON.parse(text) as Json;
  } catch {
    // reported below
  }
  if (
    !value ||
    !isString(value.apiOrigin) ||
    !isString(value.tokenEndpoint) ||
    !isString(value.clientId) ||
    !(value.session === null || isSession(value.session)) ||
    !(value.workspace === null || isWorkspace(value.workspace))
  ) {
    throw new ApiError(`${file} is damaged. Delete it and run \`npx repliqo login\` again.`);
  }
  return value as AuthState;
}

export function saveAuth(file: string, state: AuthState): void {
  writePrivateJson(file, state);
}

async function readJson(response: Response): Promise<Json> {
  try {
    const value: unknown = await response.json();
    return typeof value === "object" && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
}

/** The OAuth server's own words for a failed request, else a fallback. */
function oauthError(body: Json, fallback: string): string {
  const text = body.error_description ?? body.message ?? body.error;
  return isString(text) && text ? `${fallback}: ${text}.` : `${fallback}.`;
}

async function discover(apiOrigin: string): Promise<Metadata> {
  const response = await send(`${apiOrigin}/.well-known/oauth-authorization-server`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  const body = await readJson(response);
  const { authorization_endpoint, token_endpoint, registration_endpoint, scopes_supported } = body;
  if (
    !response.ok ||
    !isString(authorization_endpoint) ||
    !isString(token_endpoint) ||
    !isString(registration_endpoint)
  ) {
    throw new ApiError(`${apiOrigin} doesn't look like a Repliqo API (no OAuth metadata).`);
  }
  return {
    authorizationEndpoint: authorization_endpoint,
    tokenEndpoint: token_endpoint,
    registrationEndpoint: registration_endpoint,
    scopes: Array.isArray(scopes_supported) ? scopes_supported.filter(isString) : [],
  };
}

export function callbackUrl(port: number): string {
  return `http://127.0.0.1:${port}/callback`;
}

async function registerClient(metadata: Metadata): Promise<string> {
  const response = await send(metadata.registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: CALLBACK_PORTS.map(callbackUrl),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      software_id: "repliqo-cli",
      software_version: CLI_VERSION,
    }),
  });
  const body = await readJson(response);
  if (!response.ok || !isString(body.client_id)) {
    throw new ApiError(oauthError(body, "Repliqo didn't register the CLI"));
  }
  return body.client_id;
}

/** PKCE (S256): a random verifier and its SHA-256, both base64url. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Name and email from the id_token, for display only (it isn't verified). */
export function userFromIdToken(idToken: unknown): OAuthSession["user"] {
  if (!isString(idToken)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Json;
    return isString(payload.name) && isString(payload.email)
      ? { name: payload.name, email: payload.email }
      : null;
  } catch {
    return null;
  }
}

function sessionFrom(body: Json, previous?: OAuthSession): OAuthSession | null {
  const { access_token, refresh_token, expires_in, scope, id_token } = body;
  if (!isString(access_token) || !isString(refresh_token)) return null;
  return {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresAt: Date.now() + (typeof expires_in === "number" ? expires_in : 3600) * 1000,
    scopes: isString(scope) ? scope.split(" ").filter(Boolean) : (previous?.scopes ?? []),
    user: userFromIdToken(id_token) ?? previous?.user ?? null,
  };
}

async function tokenRequest(tokenEndpoint: string, form: Record<string, string>): Promise<{ response: Response; body: Json }> {
  const response = await send(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  return { response, body: await readJson(response) };
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">` +
  `<h1 style="font-size:1.4rem">${title}</h1><p>${text}</p></body>`;

/** Listens on the first free callback port and resolves with the code Repliqo sends back. */
async function listenForCode(state: string): Promise<{ port: number; code: Promise<string>; close: () => void }> {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    const error = url.searchParams.get("error");
    const received = url.searchParams.get("code");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    if (error || !received) {
      res.end(PAGE("Not signed in", "The Repliqo CLI wasn't signed in. You can close this tab."));
      rejectCode(
        new ApiError(
          error === "access_denied"
            ? "Sign-in was declined in the browser."
            : oauthError({ error: error ?? "no code" }, "Sign-in failed"),
        ),
      );
      return;
    }
    res.end(PAGE("Signed in", "The Repliqo CLI is signed in. You can close this tab and go back to your terminal."));
    resolveCode(received);
  });
  for (const port of CALLBACK_PORTS) {
    const listening = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (listening) {
      const timer = setTimeout(
        () => rejectCode(new ApiError("Sign-in timed out. Run `npx repliqo login` to try again.")),
        LOGIN_TIMEOUT_MS,
      );
      return {
        port,
        code,
        close: () => {
          clearTimeout(timer);
          server.close();
        },
      };
    }
  }
  throw new ApiError(
    `Ports ${CALLBACK_PORTS[0]}–${CALLBACK_PORTS.at(-1)} are all in use, so the browser can't hand the sign-in back. Free one and try again.`,
  );
}

/**
 * Signs the CLI in through the browser. Reuses this machine's OAuth client
 * (and so its agent) when one is saved for the same API.
 */
export async function login(
  file: string,
  apiOrigin: string,
  openPage: (url: string) => boolean,
): Promise<AuthState> {
  const saved = loadAuth(file);
  const metadata = await discover(apiOrigin);
  const clientId =
    saved?.apiOrigin === apiOrigin ? saved.clientId : await registerClient(metadata);

  const state = randomBytes(16).toString("base64url");
  const { verifier, challenge } = pkcePair();
  const callback = await listenForCode(state);
  try {
    const redirectUri = callbackUrl(callback.port);
    const url = new URL(metadata.authorizationEndpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: metadata.scopes.join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${apiOrigin}/mcp`,
    }).toString();
    const opened = openPage(url.href);
    console.log(opened ? "  Opened Repliqo in your browser to sign in." : "  Open this link to sign in:");
    console.log(`  ${url.href}`);
    console.log("  Waiting…");
    const code = await callback.code;

    const { response, body } = await tokenRequest(metadata.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    });
    const session = response.ok ? sessionFrom(body) : null;
    if (!session) throw new ApiError(oauthError(body, "Repliqo didn't finish the sign-in"));
    const next: AuthState = {
      apiOrigin,
      tokenEndpoint: metadata.tokenEndpoint,
      clientId,
      session,
      workspace: saved?.apiOrigin === apiOrigin ? saved.workspace : null,
    };
    saveAuth(file, next);
    return next;
  } finally {
    callback.close();
  }
}

/** A fresh access token: refreshes (and saves) when the current one is about to run out. */
export async function accessToken(file: string, state: AuthState, force = false): Promise<string> {
  const session = state.session;
  if (!session) throw new NotSignedInError("Not signed in. Run `npx repliqo login`.");
  if (!force && session.expiresAt - REFRESH_MARGIN_MS > Date.now()) return session.accessToken;
  const { response, body } = await tokenRequest(state.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: session.refreshToken,
    client_id: state.clientId,
  });
  const next = response.ok ? sessionFrom(body, session) : null;
  if (!next) {
    if (response.status === 400 || response.status === 401) {
      throw new NotSignedInError("Your sign-in to Repliqo expired. Run `npx repliqo login` again.");
    }
    throw new ApiError(oauthError(body, "Repliqo didn't refresh the sign-in"));
  }
  state.session = next;
  saveAuth(file, state);
  return next.accessToken;
}
