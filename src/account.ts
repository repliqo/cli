import { createInterface } from "node:readline/promises";
import { ApiError, NotSignedInError } from "./api.ts";
import { authFile, loadAuth, login as oauthLogin, saveAuth } from "./auth.ts";
import { DEFAULT_API_ORIGIN, type Workspace } from "./config.ts";
import { callToolJson, resolveCredential, type Credential } from "./mcp.ts";
import { isInteractive, openBrowser } from "./setup.ts";

/** `repliqo login`, `whoami`, `workspace` and the CLI half of `logout` (Plan 48). */

/** Shows a workspace problem in place, but never hides that the sign-in itself failed. */
function asProblem(error: unknown): Error {
  if (error instanceof NotSignedInError || !(error instanceof Error)) throw error;
  return error;
}

export async function listWorkspaces(credential: Credential): Promise<Workspace[]> {
  const result = await callToolJson(credential, "list_workspaces");
  const list = Array.isArray(result.workspaces) ? (result.workspaces as Record<string, unknown>[]) : [];
  return list.flatMap((entry) =>
    typeof entry.id === "string" && typeof entry.slug === "string" && typeof entry.name === "string"
      ? [{ id: entry.id, slug: entry.slug, name: entry.name }]
      : [],
  );
}

export function findWorkspace(workspaces: Workspace[], query: string): Workspace | undefined {
  const wanted = query.trim().toLowerCase();
  return workspaces.find((entry) => entry.slug.toLowerCase() === wanted || entry.id === query.trim());
}

function names(workspaces: Workspace[]): string {
  return workspaces.map((entry) => entry.slug).join(", ");
}

/**
 * The workspace commands work in: REPLIQO_WORKSPACE, else the saved default,
 * else the only one there is. An API key always has exactly one.
 */
export async function currentWorkspace(
  credential: Credential,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Workspace> {
  const workspaces = await listWorkspaces(credential);
  const fromEnv = env.REPLIQO_WORKSPACE?.trim();
  if (fromEnv) {
    const match = findWorkspace(workspaces, fromEnv);
    if (!match) {
      throw new ApiError(`REPLIQO_WORKSPACE is "${fromEnv}", which isn't one of yours (${names(workspaces)}).`);
    }
    return match;
  }
  const saved = credential.kind === "oauth" ? credential.state.workspace : null;
  const stillThere = saved ? workspaces.find((entry) => entry.id === saved.id) : undefined;
  if (stillThere) return stillThere;
  if (workspaces.length === 1 && workspaces[0]) return workspaces[0];
  if (workspaces.length === 0) {
    throw new ApiError("This sign-in doesn't cover any workspace. Run `npx repliqo login` and pick one.");
  }
  throw new ApiError(`Pick a workspace with \`npx repliqo workspace <slug>\` (${names(workspaces)}).`);
}

async function agentName(credential: Credential, workspace: Workspace): Promise<string | null> {
  try {
    const result = await callToolJson(credential, "get_my_agent", { workspace_id: workspace.id });
    const agent = result.agent as Record<string, unknown> | undefined;
    return typeof agent?.name === "string" ? agent.name : null;
  } catch {
    return null;
  }
}

async function askWorkspace(workspaces: Workspace[]): Promise<Workspace> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  prompt.on("SIGINT", () => {
    prompt.close();
    console.log();
    process.exit(130);
  });
  try {
    console.log("  Which workspace should commands use by default?");
    workspaces.forEach((entry, index) => console.log(`    ${index + 1}. ${entry.name} (${entry.slug})`));
    for (;;) {
      const answer = Number((await prompt.question(`  Choose 1-${workspaces.length} [1]: `)).trim() || "1");
      const picked = workspaces[answer - 1];
      if (picked) return picked;
    }
  } finally {
    prompt.close();
  }
}

export async function login(dir: string, apiOrigin: string, openPage: boolean): Promise<number> {
  const file = authFile(dir);
  const state = await oauthLogin(file, apiOrigin, (url) => openPage && openBrowser(url));
  const credential: Credential = { kind: "oauth", file, state };
  const workspaces = await listWorkspaces(credential);
  const kept = state.workspace && workspaces.find((entry) => entry.id === state.workspace?.id);
  const workspace =
    kept ||
    (workspaces.length === 1 ? workspaces[0] : undefined) ||
    (workspaces.length > 1 && isInteractive() ? await askWorkspace(workspaces) : undefined);
  state.workspace = workspace ?? null;
  saveAuth(file, state);

  const who = state.session?.user;
  console.log(`  ✓ Signed in${who ? ` as ${who.name} (${who.email})` : ""}.`);
  if (workspace) {
    const agent = await agentName(credential, workspace);
    console.log(`  ✓ Working in ${workspace.name} (${workspace.slug})${agent ? ` as the agent ${agent}` : ""}.`);
    console.log("    Its replies and changes follow that agent's settings in Settings → Agents.");
  } else if (workspaces.length > 1) {
    console.log(`  Pick a workspace with \`npx repliqo workspace <slug>\` (${names(workspaces)}).`);
  } else {
    console.log("  This sign-in doesn't cover any workspace yet.");
  }
  return 0;
}

/** Deletes the CLI's tokens on this machine; keeps its OAuth client so the next login is the same agent. */
export function signOut(dir: string): boolean {
  const file = authFile(dir);
  const state = loadAuth(file);
  if (!state?.session) return false;
  saveAuth(file, { ...state, session: null });
  return true;
}

export async function whoami(dir: string, apiOrigin: string): Promise<number> {
  const credential = resolveCredential(dir, apiOrigin);
  const workspace = await currentWorkspace(credential).catch(asProblem);
  const rows: [string, string][] = [];
  if (credential.kind === "apiKey") {
    rows.push(["Signed in", "with REPLIQO_API_KEY"]);
  } else {
    const user = credential.state.session?.user;
    rows.push(["Signed in", user ? `${user.name} (${user.email})` : "yes"]);
  }
  if (workspace instanceof Error) {
    rows.push(["Workspace", workspace.message]);
  } else {
    rows.push(["Workspace", `${workspace.name} (${workspace.slug})`]);
    const agent = await agentName(credential, workspace);
    if (agent) rows.push(["Acts as", `the agent ${agent}`]);
  }
  const origin = credential.kind === "apiKey" ? credential.apiOrigin : credential.state.apiOrigin;
  if (origin !== DEFAULT_API_ORIGIN) rows.push(["API", origin]);
  if (credential.kind === "oauth") rows.push(["Config", credential.file]);
  for (const [label, value] of rows) console.log(`${label.padEnd(10)}  ${value}`);
  return 0;
}

export async function workspace(dir: string, apiOrigin: string, query: string | undefined): Promise<number> {
  const credential = resolveCredential(dir, apiOrigin);
  const workspaces = await listWorkspaces(credential);
  if (query === undefined) {
    const found = await currentWorkspace(credential).catch(asProblem);
    const current = found instanceof Error ? null : found;
    for (const entry of workspaces) {
      console.log(`${entry.id === current?.id ? "*" : " "} ${entry.slug.padEnd(24)}  ${entry.name}`);
    }
    if (!current) console.log("\nPick one with `npx repliqo workspace <slug>`.");
    return 0;
  }
  const match = findWorkspace(workspaces, query);
  if (!match) throw new ApiError(`No workspace "${query}" (${names(workspaces)}).`);
  if (credential.kind === "apiKey") {
    console.log(`An API key works in one workspace: ${match.name} (${match.slug}).`);
    return 0;
  }
  saveAuth(credential.file, { ...credential.state, workspace: match });
  console.log(`✓ Commands now use ${match.name} (${match.slug}).`);
  return 0;
}
