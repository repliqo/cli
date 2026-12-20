import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { currentWorkspace, findWorkspace, listWorkspaces } from "./account.ts";
import { UsageError } from "./api.ts";
import { writePrivateJson } from "./config.ts";
import { confirmTool } from "./confirm.ts";
import { callTool, mcpRequest, resolveCredential, type Credential, type ToolResult } from "./mcp.ts";

/**
 * Every MCP tool as a command (Plan 48, Phase 2): `repliqo <tool> --flags`,
 * built from the tool's input schema at runtime. The CLI keeps no list of
 * commands, so a tool added to the server is a command here the next time
 * the tool list is fetched.
 */

export type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  default?: unknown;
  maxLength?: number;
};

export type ToolDef = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean };
};

/** How a flag's text becomes the tool's value. `json` covers objects, unions and arrays of objects. */
type Kind = {
  base: "string" | "integer" | "number" | "boolean" | "json";
  enumValues?: string[];
  array: boolean;
  nullable: boolean;
};

const CACHE_TTL_MS = 24 * 60 * 60_000;
const GLOBAL_FLAGS = "--json, --input <json|->, --workspace <slug>, --yes (sends and deletes don't ask first)";

function simpleKind(schema: JsonSchema): Omit<Kind, "array" | "nullable"> {
  const type = schema.type;
  if (type === "string" && Array.isArray(schema.enum)) {
    return { base: "string", enumValues: schema.enum.map(String) };
  }
  if (type === "string" || type === "integer" || type === "number" || type === "boolean") {
    return { base: type };
  }
  return { base: "json" };
}

export function kindOf(schema: JsonSchema): Kind {
  let inner = schema;
  let nullable = false;
  const variants = schema.anyOf;
  if (variants?.some((variant) => variant.type === "null")) {
    const rest = variants.filter((variant) => variant.type !== "null");
    nullable = true;
    inner = rest.length === 1 && rest[0] ? rest[0] : { anyOf: rest };
  } else if (Array.isArray(schema.type) && schema.type.includes("null")) {
    const rest = schema.type.filter((type) => type !== "null");
    nullable = true;
    inner = { ...schema, type: rest.length === 1 ? rest[0] : rest };
  }
  if (inner.type === "array" && inner.items) {
    const item = simpleKind(inner.items);
    return item.base === "json"
      ? { base: "json", array: false, nullable }
      : { ...item, array: true, nullable };
  }
  return { ...simpleKind(inner), array: false, nullable };
}

export const flagName = (property: string) => property.replaceAll("_", "-");

function placeholder(kind: Kind): string {
  if (kind.base === "boolean") return "";
  if (kind.enumValues) return ` <${kind.enumValues.join("|")}>`;
  return ` <${kind.base === "json" ? "json" : kind.base}>`;
}

/** `repliqo help <tool>`: the description and one line per flag. */
export function toolUsage(tool: ToolDef): string {
  const properties = Object.entries(tool.inputSchema.properties ?? {});
  const required = new Set(tool.inputSchema.required ?? []);
  const usage = properties
    .filter(([name]) => required.has(name) && name !== "workspace_id")
    .map(([name, schema]) => `--${flagName(name)}${placeholder(kindOf(schema))}`);
  const rows = properties.map(([name, schema]) => {
    const kind = kindOf(schema);
    const notes = [
      name === "workspace_id"
        ? "defaults to your workspace (npx repliqo workspace)"
        : required.has(name)
          ? "required"
          : "",
      kind.array ? "repeat for several" : "",
      kind.base === "boolean" && !kind.array ? `--no-${flagName(name)} for false` : "",
      kind.nullable && kind.base !== "boolean" ? `--no-${flagName(name)} for none` : "",
      // Any text flag reads stdin from "-"; only long text says so.
      kind.base === "string" && !kind.array && (schema.maxLength ?? 0) >= 1000 ? '"-" reads stdin' : "",
    ].filter(Boolean);
    const head = `  --${flagName(name)}${placeholder(kind)}`;
    const detail = [schema.description, notes.length ? `(${notes.join("; ")})` : ""].filter(Boolean).join(" ");
    return detail ? `${head}\n      ${detail}` : head;
  });
  return [
    `${tool.name}${tool.title ? ` — ${tool.title}` : ""}`,
    "",
    tool.description ?? "",
    "",
    `Usage: npx repliqo ${tool.name}${usage.length ? ` ${usage.join(" ")}` : ""}${properties.length > usage.length ? " [flags]" : ""}`,
    ...(rows.length ? ["", "Flags", ...rows] : []),
    "",
    `Also: ${GLOBAL_FLAGS}`,
  ].join("\n");
}

export type ParsedToolArgs = {
  args: Record<string, unknown>;
  json: boolean;
  help: boolean;
  yes: boolean;
  workspace?: string;
};

function coerce(flag: string, kind: Kind, value: string): unknown {
  if (kind.base === "json") {
    try {
      return JSON.parse(value);
    } catch {
      throw new UsageError(`${flag} takes JSON, got "${value}".`);
    }
  }
  if (kind.base === "integer" || kind.base === "number") {
    const number = Number(value);
    if (!value.trim() || !Number.isFinite(number) || (kind.base === "integer" && !Number.isInteger(number))) {
      throw new UsageError(`${flag} needs ${kind.base === "integer" ? "a whole number" : "a number"}, got "${value}".`);
    }
    return number;
  }
  if (kind.base === "boolean") {
    if (value !== "true" && value !== "false") throw new UsageError(`${flag} is true or false, got "${value}".`);
    return value === "true";
  }
  if (kind.enumValues && !kind.enumValues.includes(value)) {
    throw new UsageError(`${flag} must be one of ${kind.enumValues.join(", ")}, got "${value}".`);
  }
  return value;
}

/**
 * Turns `--conversation-id c1 --body - --label a --label b` into the tool's
 * arguments, checked against its schema. Pure apart from `readStdin`.
 */
export function parseToolArgs(tool: ToolDef, argv: string[], readStdin: () => string): ParsedToolArgs {
  const properties = tool.inputSchema.properties ?? {};
  const property = (flag: string) => {
    const snake = flag.replaceAll("-", "_");
    return Object.hasOwn(properties, snake) ? snake : undefined;
  };
  const flags: Record<string, unknown> = {};
  let input: Record<string, unknown> = {};
  let json = false;
  let help = false;
  let yes = false;
  let workspace: string | undefined;
  let stdinUsed = false;

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (!token.startsWith("--")) {
      throw new UsageError(`Unexpected argument "${token}". Tool inputs are flags.`);
    }
    const equals = token.indexOf("=");
    const name = token.slice(2, equals === -1 ? undefined : equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    const takeValue = (flag: string): string => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} needs a value.`);
      index++;
      return next;
    };

    if (name === "json" || name === "help") {
      if (name === "json") json = true;
      else help = true;
      continue;
    }
    if (name === "yes") {
      yes = true;
      continue;
    }
    if (name === "verbose") continue;
    if (name === "api") {
      takeValue("--api"); // read by the caller before the tool list is fetched
      continue;
    }
    if (name === "workspace") {
      workspace = takeValue("--workspace");
      continue;
    }
    if (name === "input") {
      const text = takeValue("--input");
      let value: unknown;
      try {
        value = JSON.parse(text === "-" ? readStdin() : text);
      } catch {
        throw new UsageError("--input takes a JSON object, or - to read one from stdin.");
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new UsageError("--input takes a JSON object.");
      }
      input = value as Record<string, unknown>;
      if (text === "-") stdinUsed = true;
      continue;
    }

    const negated = name.startsWith("no-") && property(name.slice(3)) !== undefined && property(name) === undefined;
    const key = property(negated ? name.slice(3) : name);
    if (!key) throw new UsageError(`${tool.name} has no flag --${name}.`);
    const schema = properties[key] ?? {};
    const kind = kindOf(schema);
    const flag = `--${flagName(key)}`;

    if (negated) {
      if (inline !== undefined) throw new UsageError(`--no-${flagName(key)} doesn't take a value.`);
      if (kind.base === "boolean" && !kind.array) flags[key] = false;
      else if (kind.nullable) flags[key] = null;
      else throw new UsageError(`${flag} can't be turned off.`);
      continue;
    }
    if (kind.base === "boolean" && !kind.array) {
      flags[key] = inline === undefined ? true : coerce(flag, kind, inline);
      continue;
    }
    let text = takeValue(flag);
    if (text === "-" && kind.base === "string" && !kind.array) {
      if (stdinUsed) throw new UsageError("Only one flag can read stdin.");
      stdinUsed = true;
      text = readStdin().replace(/\r?\n$/, "");
    }
    if (kind.array) {
      const values = text.startsWith("[") ? (coerce(flag, { ...kind, base: "json" }, text) as unknown[]) : [coerce(flag, kind, text)];
      flags[key] = [...((flags[key] as unknown[] | undefined) ?? []), ...values];
    } else {
      flags[key] = coerce(flag, kind, text);
    }
  }

  const args = { ...input, ...flags };
  if (!help) {
    const missing = (tool.inputSchema.required ?? []).filter(
      (key) => key !== "workspace_id" && args[key] === undefined,
    );
    if (missing.length) {
      throw new UsageError(`${tool.name} needs ${missing.map((key) => `--${flagName(key)}`).join(", ")}.`);
    }
  }
  return { args, json, help, yes, ...(workspace === undefined ? {} : { workspace }) };
}

/** Which credential the cached list belongs to: a new sign-in or key may see other tools. */
function cacheKey(credential: Credential): string {
  if (credential.kind === "apiKey") {
    return `${credential.apiOrigin} key:${createHash("sha256").update(credential.key).digest("hex").slice(0, 16)}`;
  }
  const scopes = [...(credential.state.session?.scopes ?? [])].sort().join(" ");
  return `${credential.state.apiOrigin} oauth:${credential.state.clientId} ${scopes}`;
}

export function toolsCacheFile(dir: string): string {
  return path.join(dir, "tools.json");
}

export function clearToolsCache(dir: string): void {
  rmSync(toolsCacheFile(dir), { force: true });
}

export async function loadTools(dir: string, credential: Credential, refresh = false): Promise<ToolDef[]> {
  const file = toolsCacheFile(dir);
  const key = cacheKey(credential);
  if (!refresh) {
    try {
      const cached = JSON.parse(readFileSync(file, "utf8")) as { key?: string; fetchedAt?: number; tools?: ToolDef[] };
      if (cached.key === key && Date.now() - (cached.fetchedAt ?? 0) < CACHE_TTL_MS && Array.isArray(cached.tools)) {
        return cached.tools;
      }
    } catch {
      // no cache, or a damaged one: fetch
    }
  }
  const result = await mcpRequest(credential, "tools/list");
  const tools = (Array.isArray(result.tools) ? (result.tools as ToolDef[]) : []).filter(
    (tool) => typeof tool.name === "string" && typeof tool.inputSchema === "object",
  );
  writePrivateJson(file, { key, fetchedAt: Date.now(), tools });
  return tools;
}

/** `--api` has to be known before the tool list is fetched. */
function apiFlag(argv: string[]): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] ?? "";
    if (token.startsWith("--api=")) return token.slice(6);
    if (token === "--api") return argv[index + 1];
  }
  return undefined;
}

async function findTool(dir: string, credential: Credential, query: string): Promise<ToolDef> {
  const name = query.replaceAll("-", "_");
  const lookup = (tools: ToolDef[]) => tools.find((tool) => tool.name === name);
  const tool = lookup(await loadTools(dir, credential)) ?? lookup(await loadTools(dir, credential, true));
  if (tool) return tool;
  // Suggest the tools that share the most words with what was typed.
  const words = name.split("_").filter((word) => word.length > 2);
  const scored = (await loadTools(dir, credential)).map((candidate) => ({
    name: candidate.name,
    score: words.filter((word) => candidate.name.includes(word)).length,
  }));
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  const close = best === 0 ? [] : scored.filter((entry) => entry.score === best).slice(0, 5).map((entry) => entry.name);
  throw new UsageError(
    `Unknown command or tool "${query}".${close.length ? ` Did you mean ${close.join(", ")}?` : ""} Run \`npx repliqo tools\` to list them.`,
  );
}

export async function workspaceId(credential: Credential, flag: string | undefined): Promise<string> {
  if (flag !== undefined) {
    const workspaces = await listWorkspaces(credential);
    const match = findWorkspace(workspaces, flag);
    if (!match) throw new UsageError(`No workspace "${flag}" (${workspaces.map((entry) => entry.slug).join(", ")}).`);
    return match.id;
  }
  // The saved default needs no round trip; the server still checks access.
  if (credential.kind === "oauth" && credential.state.workspace && !process.env.REPLIQO_WORKSPACE?.trim()) {
    return credential.state.workspace.id;
  }
  return (await currentWorkspace(credential)).id;
}

function readStdin(): string {
  return readFileSync(0, "utf8");
}

/** What `--json` prints: the structured result, else the text as JSON, else `{ text }`. */
export function resultJson(result: ToolResult): unknown {
  if (result.structured) return result.structured;
  try {
    return JSON.parse(result.text);
  } catch {
    return { text: result.text };
  }
}

/** `repliqo <tool> [--flags]`. */
export async function runTool(dir: string, defaultApi: (flag: string | undefined) => string, argv: string[]): Promise<number> {
  const [query = "", ...rest] = argv;
  const credential = resolveCredential(dir, defaultApi(apiFlag(rest)));
  const tool = await findTool(dir, credential, query);
  const parsed = parseToolArgs(tool, rest, readStdin);
  if (parsed.help) {
    console.log(toolUsage(tool));
    return 0;
  }
  const args = { ...parsed.args };
  if (tool.inputSchema.properties?.workspace_id && args.workspace_id === undefined) {
    args.workspace_id = await workspaceId(credential, parsed.workspace);
  }
  if (!(await confirmTool(credential, tool.name, args, { yes: parsed.yes }))) return 1;
  const result = await callTool(credential, tool.name, args);
  if (result.isError) {
    console.error(result.text || `${tool.name} failed.`);
    return 1;
  }
  console.log(parsed.json ? JSON.stringify(resultJson(result), null, 2) : result.text);
  return 0;
}

/** `repliqo tools [<filter>]`. */
export async function listTools(dir: string, apiOrigin: string, filter: string | undefined, json: boolean): Promise<number> {
  const credential = resolveCredential(dir, apiOrigin);
  const needle = filter?.toLowerCase().replaceAll("-", "_");
  const tools = (await loadTools(dir, credential, true))
    .filter((tool) => !needle || tool.name.includes(needle) || (tool.title ?? "").toLowerCase().includes(needle.replaceAll("_", " ")))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (json) {
    console.log(
      JSON.stringify(
        tools.map(({ name, title, description, annotations }) => ({
          name,
          title,
          description,
          readOnly: annotations?.readOnlyHint === true,
        })),
        null,
        2,
      ),
    );
    return 0;
  }
  if (tools.length === 0) {
    console.log(filter ? `No tool matches "${filter}".` : "No tools: this sign-in can't use any.");
    return filter ? 1 : 0;
  }
  const width = Math.max(...tools.map((tool) => tool.name.length));
  for (const tool of tools) console.log(`${tool.name.padEnd(width)}  ${tool.title ?? ""}`);
  console.log(`\n${tools.length} tool${tools.length === 1 ? "" : "s"}. \`npx repliqo help <tool>\` shows one's flags.`);
  return 0;
}

/** `repliqo help <tool>`. */
export async function toolHelp(dir: string, apiOrigin: string, query: string): Promise<number> {
  const credential = resolveCredential(dir, apiOrigin);
  console.log(toolUsage(await findTool(dir, credential, query)));
  return 0;
}

