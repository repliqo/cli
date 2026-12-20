import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NotSignedInError } from "./api.ts";
import { accessToken, authFile, CALLBACK_PORTS, loadAuth, login, pkcePair, saveAuth, userFromIdToken } from "./auth.ts";
import { callToolJson, resolveCredential } from "./mcp.ts";

const root = mkdtempSync(path.join(tmpdir(), "repliqo-auth-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// login prints the sign-in link; keep the test output readable.
beforeAll(() => {
  spyOn(console, "log").mockImplementation(() => {});
});

// A fake Repliqo: OAuth metadata, client registration, the token endpoint and /mcp.
let registrations = 0;
let challenge = "";
let tokenCount = 0;
let rejectNextMcp = false;
const issued = new Set<string>();
const idToken = `x.${Buffer.from(JSON.stringify({ name: "Sam Lee", email: "sam@example.com" })).toString("base64url")}.y`;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const origin = url.origin;
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        scopes_supported: ["openid", "inbox:read", "inbox:send"],
      });
    }
    if (url.pathname === "/register") {
      registrations++;
      const body = (await req.json()) as { redirect_uris: string[]; token_endpoint_auth_method: string };
      expect(body.redirect_uris).toEqual(CALLBACK_PORTS.map((port) => `http://127.0.0.1:${port}/callback`));
      expect(body.token_endpoint_auth_method).toBe("none");
      return Response.json({ client_id: "client-1" }, { status: 201 });
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await req.text());
      const tokens = () => {
        const access = `at-${++tokenCount}`;
        issued.add(access);
        return Response.json({
          access_token: access,
          refresh_token: `rt-${tokenCount}`,
          expires_in: 3600,
          scope: "openid inbox:read inbox:send",
          id_token: idToken,
        });
      };
      if (form.get("grant_type") === "authorization_code") {
        const verifier = form.get("code_verifier") ?? "";
        const ok =
          form.get("code") === "code-1" &&
          form.get("client_id") === "client-1" &&
          createHash("sha256").update(verifier).digest("base64url") === challenge;
        return ok ? tokens() : Response.json({ error: "invalid_grant" }, { status: 401 });
      }
      if (form.get("grant_type") === "refresh_token") {
        return form.get("refresh_token") === "dead"
          ? Response.json({ error: "invalid_grant", error_description: "refresh token expired" }, { status: 401 })
          : tokens();
      }
    }
    if (url.pathname === "/mcp") {
      const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (rejectNextMcp || !(issued.has(token) || token === "rq_live_key")) {
        rejectNextMcp = false;
        return new Response("unauthorized", { status: 401 });
      }
      const rpc = (await req.json()) as { id: number; method: string; params: { name: string } };
      const workspaces = { workspaces: [{ id: "ws1", slug: "fernbrook", name: "Fernbrook" }] };
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify(workspaces) }], structuredContent: workspaces },
      });
    }
    return new Response("not found", { status: 404 });
  },
});
const apiOrigin = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

/** Plays the browser: approves the consent and follows the redirect to the CLI. */
function approve(authorizeUrl: string): boolean {
  const url = new URL(authorizeUrl);
  challenge = url.searchParams.get("code_challenge") ?? "";
  const callback = new URL(url.searchParams.get("redirect_uri") ?? "");
  callback.searchParams.set("code", "code-1");
  callback.searchParams.set("state", url.searchParams.get("state") ?? "");
  void fetch(callback);
  return true;
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(root, "config-"));
});

describe("login", () => {
  test("signs in, saves the tokens privately, and reuses the client next time", async () => {
    const file = authFile(dir);
    const first = await login(file, apiOrigin, approve);
    expect(first.clientId).toBe("client-1");
    expect(first.session?.user).toEqual({ name: "Sam Lee", email: "sam@example.com" });
    expect(first.session?.scopes).toEqual(["openid", "inbox:read", "inbox:send"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    await login(file, apiOrigin, approve);
    // One OAuth client per machine: the server keys the CLI's agent on it.
    expect(registrations).toBe(1);
    expect(loadAuth(file)?.session?.accessToken).toBe(`at-${tokenCount}`);
  });

  test("a different API registers its own client", async () => {
    const file = authFile(dir);
    saveAuth(file, {
      apiOrigin: "https://elsewhere.example",
      tokenEndpoint: "https://elsewhere.example/token",
      clientId: "other",
      session: null,
      workspace: null,
    });
    const before = registrations;
    await login(file, apiOrigin, approve);
    expect(registrations).toBe(before + 1);
  });
});

describe("tokens", () => {
  test("refreshes an expiring access token and saves the new one", async () => {
    const file = authFile(dir);
    const state = await login(file, apiOrigin, approve);
    state.session = { ...state.session!, expiresAt: Date.now() };
    const token = await accessToken(file, state);
    expect(token).toBe(`at-${tokenCount}`);
    expect(loadAuth(file)?.session?.accessToken).toBe(token);
  });

  test("an expired refresh token means signing in again", async () => {
    const file = authFile(dir);
    const state = await login(file, apiOrigin, approve);
    state.session = { ...state.session!, refreshToken: "dead", expiresAt: 0 };
    await expect(accessToken(file, state)).rejects.toBeInstanceOf(NotSignedInError);
  });
});

describe("mcp", () => {
  test("retries once with a refreshed token after a 401", async () => {
    await login(authFile(dir), apiOrigin, approve);
    rejectNextMcp = true;
    const result = await callToolJson(resolveCredential(dir, apiOrigin, {}), "list_workspaces");
    expect(result.workspaces).toEqual([{ id: "ws1", slug: "fernbrook", name: "Fernbrook" }]);
  });

  test("REPLIQO_API_KEY wins over a saved sign-in", async () => {
    await login(authFile(dir), apiOrigin, approve);
    const credential = resolveCredential(dir, apiOrigin, { REPLIQO_API_KEY: "rq_live_key" });
    expect(credential.kind).toBe("apiKey");
    expect((await callToolJson(credential, "list_workspaces")).workspaces).toHaveLength(1);
  });

  test("not signed in says how to sign in", () => {
    expect(() => resolveCredential(dir, apiOrigin, {})).toThrow(/npx repliqo login/);
  });
});

describe("helpers", () => {
  test("PKCE challenge is the verifier's SHA-256", () => {
    const { verifier, challenge: value } = pkcePair();
    expect(value).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });

  test("reads name and email from an id_token, and ignores junk", () => {
    expect(userFromIdToken(idToken)).toEqual({ name: "Sam Lee", email: "sam@example.com" });
    expect(userFromIdToken("not-a-jwt")).toBeNull();
    expect(userFromIdToken(undefined)).toBeNull();
  });

  test("a damaged auth.json says how to fix it", () => {
    const file = authFile(dir);
    writeFileSync(file, "{");
    expect(() => loadAuth(file)).toThrow(/is damaged/);
  });
});
