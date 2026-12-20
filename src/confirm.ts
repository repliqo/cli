import { createInterface } from "node:readline/promises";
import { callTool, type Credential } from "./mcp.ts";
import { isInteractive } from "./setup.ts";

/**
 * The CLI's only checks of its own (Plan 48, decision 9): on a terminal, sends
 * and deletes ask first. The server still decides what's allowed. Tool
 * annotations can't pick these, because every write is marked destructive.
 */

const SENDS = new Set(["send_email", "send_reply", "send_forward", "send_reply_draft"]);
const DELETES = /^(delete|remove|revoke|discard)_/;
const PREVIEW_LINES = 8;

export function confirmationFor(tool: string): "send" | "delete" | null {
  if (SENDS.has(tool)) return "send";
  return DELETES.test(tool) ? "delete" : null;
}

async function ask(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // Without a listener, readline swallows Ctrl+C and the question never settles.
  prompt.on("SIGINT", () => {
    prompt.close();
    console.log();
    process.exit(130);
  });
  try {
    return /^y(es)?$/i.test((await prompt.question(question)).trim());
  } finally {
    prompt.close();
  }
}

/** The thread's subject and contacts, from the header get_conversation writes before its messages. */
async function thread(credential: Credential, args: Record<string, unknown>): Promise<string | null> {
  const result = await callTool(credential, "get_conversation", {
    workspace_id: args.workspace_id,
    conversation_id: args.conversation_id,
  }).catch(() => null);
  if (!result || result.isError) return null;
  const header = result.text.split("\n\n")[0]?.split("\n") ?? [];
  const field = (name: string) => header.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const subject = field("Subject");
  const contacts = field("Contacts");
  if (subject === undefined) return null;
  return `"${subject}"${contacts && contacts !== "none" ? ` with ${contacts}` : ""}`;
}

function preview(body: string): string[] {
  const lines = body.split("\n");
  const more = lines.length - PREVIEW_LINES;
  return [
    ...lines.slice(0, PREVIEW_LINES).map((line) => `  │ ${line}`),
    ...(more > 0 ? [`  │ … ${more} more line${more === 1 ? "" : "s"}`] : []),
  ];
}

const flagOf = (key: string) => `--${key.replaceAll("_", "-")}`;

/**
 * Shows what a send or delete will do and asks, on a terminal only. True
 * means go ahead. `from` names the inbox when the caller knows it.
 */
export async function confirmTool(
  credential: Credential,
  tool: string,
  args: Record<string, unknown>,
  options: { yes: boolean; from?: string },
): Promise<boolean> {
  const kind = confirmationFor(tool);
  if (!kind || options.yes || !isInteractive()) return true;

  const lines: string[] = [];
  if (kind === "send") {
    if (options.from) lines.push(`From: ${options.from}`);
    if (typeof args.conversation_id === "string") {
      const about = await thread(credential, args);
      lines.push(`${tool === "send_forward" ? "Forwarding" : "Replying in"}: ${about ?? args.conversation_id}`);
    }
    for (const key of ["to", "cc", "bcc"]) {
      const value = args[key];
      if (Array.isArray(value) && value.length) lines.push(`${key[0]?.toUpperCase()}${key.slice(1)}: ${value.join(", ")}`);
    }
    if (args.reply_all === true) lines.push("Reply all: yes");
    if (typeof args.subject === "string") lines.push(`Subject: ${args.subject}`);
    if (tool === "send_reply_draft") lines.push("Sends the reply draft saved in this conversation.");
    const text = typeof args.body === "string" ? args.body : typeof args.note === "string" ? args.note : "";
    if (text) lines.push(...preview(text));
  } else {
    const shown = Object.entries(args)
      .filter(([key]) => key !== "workspace_id")
      .map(([key, value]) => `${flagOf(key)} ${typeof value === "string" ? value : JSON.stringify(value)}`);
    lines.push(`${tool}${shown.length ? ` ${shown.join(" ")}` : ""}`);
  }
  for (const line of lines) console.log(line);
  const yes = await ask(kind === "send" ? "Send it? [y/N] " : "This can't be undone. Go ahead? [y/N] ");
  if (!yes) console.log(kind === "send" ? "Not sent." : "Cancelled.");
  return yes;
}
