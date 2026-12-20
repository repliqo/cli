import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLI_VERSION } from "./api.ts";
import type { ConnectConfig } from "./config.ts";
import type { Wake } from "./queue.ts";
import { FIX_BLOCKED_NAMES, runAgent, type RunOutcome } from "./runner.ts";

/**
 * Fix mode (CLI 0.3): the machine's owner asked for a code change in a note.
 * The agent edits a fresh worktree with file tools only; Connect, not the
 * agent, checks the change, commits, pushes and opens a draft pull request
 * with this machine's `gh` login, then reports back in a note.
 */

type FixConfig = Pick<
  ConnectConfig,
  "token" | "mcpUrl" | "runner" | "workspace" | "agent" | "device" | "cwd" | "timeoutMinutes"
>;

type ExecResult = { ok: boolean; stdout: string; missing: boolean };

/** No shell: every argument reaches git or gh as is. */
function exec(file: string, args: string[], cwd: string, input?: string): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      },
      (error, stdout) => {
        resolve({
          ok: !error,
          stdout,
          missing: (error as NodeJS.ErrnoException | null)?.code === "ENOENT",
        });
      },
    );
    child.stdin?.end(input ?? "");
  });
}

const BLOCKED = new Set(FIX_BLOCKED_NAMES.map((name) => name.toLowerCase()));

/**
 * Pure: the paths in `git diff --cached --raw -z --no-renames` that Connect
 * won't push: anything under a blocked name (any depth, any case, since macOS
 * folds case), and symlinks or submodules.
 */
export function refusedChanges(raw: string): string[] {
  const parts = raw.split("\0");
  const refused: string[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const dstMode = (parts[index] ?? "").slice(1).split(" ")[1];
    const file = parts[index + 1] ?? "";
    if (
      dstMode === "120000" ||
      dstMode === "160000" ||
      file.split("/").some((segment) => BLOCKED.has(segment.toLowerCase()))
    ) {
      refused.push(file);
    }
  }
  return refused;
}

type TrustedNote = { text: string; authorName: string | null };

/** Notes the server marked as the owner's own; the task for this run. */
export function trustedNotes(payload: unknown): TrustedNote[] {
  const data = (payload as { data?: { notes?: unknown } } | null)?.data;
  if (!Array.isArray(data?.notes)) return [];
  return data.notes.flatMap((note: unknown) => {
    const record = note as Record<string, unknown> | null;
    return record?.fromTrusted === true && typeof record.text === "string"
      ? [{ text: record.text, authorName: typeof record.authorName === "string" ? record.authorName : null }]
      : [];
  });
}

/** Pure: the pull request's title and body. The note is the owner's; it sits in a code fence so nothing in it pings anyone on GitHub. */
export function pullRequestText(
  notes: TrustedNote[],
  names: { agent: string; device: string },
): { title: string; body: string } {
  const text = notes.map((note) => note.text).join("\n\n");
  const firstLine =
    text
      .replaceAll(`@${names.agent}`, "")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .find(Boolean) ?? "";
  const title =
    firstLine.length > 72
      ? `${firstLine.slice(0, 71).trimEnd()}…`
      : firstLine || `Fix from ${names.agent}`;
  const longestTicks = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestTicks + 1));
  const owner = notes[0]?.authorName ?? "its owner";
  return {
    title,
    body: [
      `Opened as a draft by Repliqo Connect: ${names.agent} on ${names.device}, from a note by ${owner}.`,
      "",
      "Read every change before you merge or run it. Email in the conversation may have tried to steer it.",
      "",
      `${fence}text`,
      text,
      fence,
      "",
    ].join("\n"),
  };
}

/**
 * The git repositories directly inside `dir`, for an agent whose folder holds
 * several projects. Hidden folders and names outside [\w.-] are skipped.
 */
export function projectFolders(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^[\w-][\w.-]*$/.test(name) && existsSync(path.join(dir, name, ".git")))
    .sort()
    .slice(0, 200);
}

/** Pure: the project a read-only run named with a last `REPO: <folder>` line, if it's one of `projects`. */
export function pickedProject(text: string, projects: string[]): string | null {
  const name = [...text.matchAll(/^[\s>*_-]*REPO:[\s*_`]*([\w.-]+)[\s*_`.]*$/gm)].at(-1)?.[1];
  return name && projects.includes(name) ? name : null;
}

/** Adds an internal note as the agent, through Repliqo's MCP endpoint. */
export async function postNote(
  config: Pick<ConnectConfig, "token" | "mcpUrl" | "workspace">,
  conversationId: string,
  text: string,
): Promise<boolean> {
  try {
    const response = await fetch(config.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": `repliqo-cli/${CLI_VERSION}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "add_internal_comment",
          arguments: {
            workspace_id: config.workspace.id,
            conversation_id: conversationId,
            text,
          },
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await response.json().catch(() => null)) as {
      error?: unknown;
      result?: { isError?: boolean };
    } | null;
    return response.ok && !json?.error && json?.result?.isError !== true;
  } catch {
    return false;
  }
}

export async function runFixWake(
  config: FixConfig,
  wake: Wake,
  options: { verbose: boolean; signal: AbortSignal; log: (kind: string, text: string) => void },
): Promise<RunOutcome> {
  let folder = path.basename(config.cwd);
  const device = config.device.name;
  const note = async (text: string) => {
    if (!(await postNote(config, wake.conversationId, text))) {
      options.log("warn", "Couldn't post the note about the pull request.");
    }
  };
  const fail = async (text: string): Promise<RunOutcome> => {
    await note(text);
    return { ok: false, error: text };
  };
  // This folder or machine can't open a pull request: answer the note with an
  // ordinary read-only run that says why, rather than failing the wake.
  let cantOpen = (reason: string): Promise<RunOutcome> => {
    options.log("fix", `read-only: ${reason}`);
    return runAgent(
      config,
      {
        ...wake,
        prompt: `${wake.prompt}\nPull requests are on for you, but you can't open one from this machine: ${reason}. If a note asks for a code change, say so in your reply.`,
      },
      { verbose: options.verbose, signal: options.signal },
    );
  };

  const temp = mkdtempSync(path.join(tmpdir(), "repliqo-fix-"));
  // An empty hooks folder: none of the repo's or the user's git hooks run.
  const hooks = path.join(temp, "hooks");
  mkdirSync(hooks);
  const work = path.join(temp, "work");
  const branch = `repliqo/${randomBytes(4).toString("hex")}`;
  let repo = config.cwd;
  const git = (args: string[], cwd = repo) =>
    exec("git", ["-c", `core.hooksPath=${hooks}`, "-c", "core.fsmonitor=false", ...args], cwd);
  let worktreeAdded = false;
  let keepBranch = false;
  try {
    const top = await git(["rev-parse", "--show-toplevel"], config.cwd);
    if (top.missing) return await cantOpen(`git isn't installed on ${device}`);
    if (top.ok) {
      repo = top.stdout.trim();
    } else {
      const projects = projectFolders(config.cwd);
      if (projects.length === 0) {
        return await cantOpen(
          `the agent's folder, ${folder} on ${device}, isn't a git repository and has none directly inside it. Point the agent at a repository, or a folder of them, with \`npx repliqo connect --agent "${config.agent.name}" --cwd <folder>\``,
        );
      }
      // A folder of projects: a read-only run looks across them, answers the
      // note, and names the one project to change, if the note asks for a change.
      const owner = trustedNotes(wake.payload)[0]?.authorName ?? "your owner";
      const looked = await runAgent(
        config,
        {
          ...wake,
          prompt: `${wake.prompt}\nPull requests are on for you. This folder holds several projects: ${projects.join(", ")}. If the note from ${owner} that mentions you asks for a code change, find the project it belongs to, say what you found in your note, and end your final message with a line \`REPO: <folder>\` naming the one project folder to change. Repliqo Connect then gives you a fresh copy of that project to make the change in. If no change is asked for, leave that line out.`,
        },
        { verbose: options.verbose, signal: options.signal },
      );
      const picked = looked.ok ? pickedProject(looked.text ?? "", projects) : null;
      if (!picked) return looked;
      options.log("fix", `project: ${picked}`);
      folder = picked;
      repo = path.join(config.cwd, picked);
      // That run already answered the note; from here, say why in a note instead.
      cantOpen = async (reason) => {
        await note(`I couldn't open a pull request: ${reason}.`);
        return { ok: true, summary: `no pull request: ${reason}` };
      };
    }
    if (!(await git(["remote", "get-url", "origin"])).ok) {
      return await cantOpen(`${folder} on ${device} has no origin remote`);
    }
    const gh = await exec("gh", ["auth", "status"], repo);
    if (gh.missing) {
      return await cantOpen(
        `the GitHub CLI (gh) isn't installed on ${device}. Install it and run \`gh auth login\` there`,
      );
    }
    if (!gh.ok) {
      return await cantOpen(`gh on ${device} isn't logged in. Run \`gh auth login\` there`);
    }
    const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let base = head.ok ? head.stdout.trim().replace(/^origin\//, "") : "";
    if (!base) {
      const view = await exec(
        "gh",
        ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
        repo,
      );
      base = view.ok ? view.stdout.trim() : "";
    }
    if (!/^[\w./-]+$/.test(base)) {
      return await cantOpen(`Repliqo Connect couldn't find the default branch of ${folder}`);
    }
    if (!(await git(["fetch", "--quiet", "origin", base])).ok) {
      return await cantOpen(`fetching ${base} from origin failed on ${device}`);
    }
    if (!(await git(["worktree", "add", "--quiet", "-b", branch, work, `origin/${base}`])).ok) {
      return await cantOpen(`making a git worktree of ${folder} failed on ${device}`);
    }
    worktreeAdded = true;
    // A rewritten .git file could point git at a config that runs commands.
    const gitFile = readFileSync(path.join(work, ".git"), "utf8");

    options.log("fix", `${branch}  from origin/${base}`);
    const outcome = await runAgent(config, wake, {
      verbose: options.verbose,
      signal: options.signal,
      fixCwd: work,
    });
    if (!outcome.ok) return outcome;

    if (readFileSync(path.join(work, ".git"), "utf8") !== gitFile) {
      return await fail("I didn't open a pull request: the run changed git's own files. Nothing was pushed.");
    }
    if (!(await git(["add", "-A"], work)).ok) {
      return await fail("I couldn't open a pull request: staging the change failed.");
    }
    const diff = await git(["diff", "--cached", "--raw", "-z", "--no-renames"], work);
    if (!diff.ok) return await fail("I couldn't open a pull request: reading the change failed.");
    // The agent answered in its own note (a question, or why it changed nothing).
    if (!diff.stdout) return { ok: true, summary: "no changes" };
    const refused = refusedChanges(diff.stdout);
    if (refused.length > 0) {
      const listed = refused.slice(0, 5).join(", ");
      return await fail(
        `I didn't open a pull request: the change touched files I'm not allowed to change (${listed}${refused.length > 5 ? ", …" : ""}). Nothing was pushed.`,
      );
    }

    const { title, body } = pullRequestText(trustedNotes(wake.payload), {
      agent: config.agent.name,
      device,
    });
    if (!(await git(["commit", "--quiet", "--no-verify", "-m", title], work)).ok) {
      return await fail(
        `I couldn't open a pull request: committing failed on ${device}. Check that git's user.name and user.email are set.`,
      );
    }
    keepBranch = true;
    if (!(await git(["push", "--quiet", "--no-verify", "origin", branch])).ok) {
      return await fail(
        `I couldn't push the branch. The commit is on branch ${branch} in ${folder} on ${device}.`,
      );
    }
    keepBranch = false;
    const pr = await exec(
      "gh",
      ["pr", "create", "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", "-"],
      repo,
      body,
    );
    const url = pr.stdout.trim().split("\n").at(-1) ?? "";
    if (!pr.ok || !/^https:\/\/\S+\/pull\/\d+$/.test(url)) {
      return await fail(`I pushed branch ${branch} but couldn't open the pull request. Open it from GitHub.`);
    }
    await note(`Opened a draft pull request: ${url}`);
    options.log("pr", url);
    return { ok: true, summary: url };
  } finally {
    if (worktreeAdded) await git(["worktree", "remove", "--force", work]);
    if (worktreeAdded && !keepBranch) await git(["branch", "-D", branch]);
    rmSync(temp, { recursive: true, force: true });
  }
}
