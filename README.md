# repliqo

Use Repliqo from your terminal, and run your Repliqo agent on your own machine.

```
npx repliqo login
npx repliqo connect
```

Pairs this machine with one Repliqo agent in your browser, then keeps an outbound WebSocket open to Repliqo (no open port, no tunnel, works behind NAT). When the agent is woken, for example when a conversation is assigned to it, the CLI runs an agent CLI on this machine. That agent talks to Repliqo's MCP server as the agent. The model runs here, with your own login or API key.

Requires Node.js 22 or newer.

## Sign in

```
npx repliqo login                Sign the CLI in through your browser
npx repliqo whoami               Show who the CLI acts as, and in which workspace
npx repliqo workspace [<slug>]   List your workspaces, or pick the one commands use
npx repliqo logout               Sign the CLI out on this machine
```

`login` opens Repliqo's consent page, the same one Claude and ChatGPT use: you choose the workspace, the inboxes, and whether its email sends straight away or waits for approval. Like any app connected to Repliqo, the CLI works as an agent of yours, "Repliqo CLI (your name)", with that agent's settings under Settings → Agents. Signing in again on the same machine keeps the same agent.

The sign-in is saved in `~/.config/repliqo/auth.json` (mode 0600) and refreshes itself; after 7 days without use, run `login` again. `logout` deletes it from this machine. To stop the agent everywhere, pause it in Settings → Agents.

For scripts and CI, skip `login` and set `REPLIQO_API_KEY` to a workspace API key (Settings → Agents → Connect an agent → API key). It wins over a saved sign-in. With several workspaces, `REPLIQO_WORKSPACE=<slug>` picks one for a single command.

Exit codes: `0` ok, `1` failed, `2` bad arguments, `3` not signed in or not allowed, `4` Repliqo couldn't be reached.

## Read and reply

```
npx repliqo inbox [--inbox <inbox>] [--view open|later|done] [--limit <n>]
npx repliqo read <conversation> [--full]
npx repliqo search <query> [--limit <n>]
npx repliqo reply <conversation> [--message <text>] [--draft] [--all]
npx repliqo send --to <address> --subject <text> [--message <text>] [--from <inbox>]
npx repliqo archive <conversation>
npx repliqo snooze <conversation> --until <2h|3d|1w|tomorrow|date>
npx repliqo assign <conversation> --to <person>
```

`inbox` and `search` print one conversation per line, its id first, for `read`, `reply` and the rest. Inboxes go by slug or name, and people by name or email.

`reply` and `send` take the message from `--message`, from stdin with `--message -`, or else from `$EDITOR`. `reply --draft` saves a draft for a teammate to send instead. Repliqo works out who a reply goes to and adds the inbox's signature.

On a terminal, sends and deletes (here and in the generated commands below) show what they'll do and ask first; `--yes` skips that. Without a terminal nothing asks, and the agent's sending rules in Repliqo still apply. `npx repliqo help <command>` shows a command's flags, and `--json` prints the tool's own result.

## Every Repliqo tool

Everything Repliqo's MCP server can do is a command, built from the server's own tool list, so new tools show up here without a CLI update.

```
npx repliqo tools [<filter>]        List the tools this sign-in can use
npx repliqo help <tool>             Show a tool's description and flags
npx repliqo <tool> [--flags]        Run one
```

```
npx repliqo list_conversations --view open --limit 10
npx repliqo get_conversation --conversation-id <id>
echo "Thanks, it's on its way." | npx repliqo send_reply --conversation-id <id> --body -
npx repliqo archive-conversation --conversation-id <id> --workspace acme
```

- Flags are the tool's inputs in kebab-case (`conversation_id` → `--conversation-id`). Repeat a flag for a list, pass JSON for anything nested, and use `--no-<flag>` to turn a switch off or clear a value.
- `-` as a text value reads it from stdin. `--input '<json>'` (or `--input -`) passes all the inputs as one JSON object; flags win over it.
- `workspace_id` defaults to your workspace (`repliqo workspace`); `--workspace <slug>` overrides it for one command.
- Output is the tool's own text; `--json` prints the structured result instead.
- The tool list is cached for a day in `tools.json` next to `auth.json`. `repliqo tools` always fetches it fresh.

## A skill for your coding agent

[`skills/repliqo-cli`](skills/repliqo-cli/SKILL.md) teaches Claude Code, Codex and other agents to work in Repliqo through this CLI: which commands to start with, `--json`, stdin for long text, and to draft rather than send unless asked. Copy the folder into `~/.claude/skills/` or `~/.codex/skills/`.

## Run an agent on this machine

```
npx repliqo connect              Pair (first time), then listen for wakes for every agent paired here
npx repliqo connect --add        Pair another agent; the same process runs them all
npx repliqo connect --install    Keep listening in the background (launchd on macOS, systemd --user on Linux)
npx repliqo connect --uninstall  Remove the background service
npx repliqo status               Show each agent's workspace, device, runner, plus the service state
npx repliqo connect --disconnect Disconnect this machine and delete its config (--agent <name>: just that agent)
```

Before 0.4, `npx repliqo logout` disconnected the machine. It still does when the CLI isn't signed in.

Runs happen in the directory where you first ran `connect`, so an agent can read a codebase for context. Run from your home folder (or `/`), they happen in an empty `work` folder next to the config instead, so the agent can't read `~/.ssh` and the like. At most 2 run at once, one per conversation. A wake for a conversation that's already running waits; only the newest waiting wake per conversation is kept.

### On a server

Over SSH (or on Linux without a display) the CLI doesn't open a browser: open the printed link on any device and approve it there. Sign the runner in first (`claude`, or `codex login --device-auth`), then:

```
npx repliqo connect --runner claude --install
loginctl enable-linger $USER
```

The service doesn't inherit your shell, so `--install` copies runner sign-in variables that are set (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `CODEX_API_KEY`, `CODEX_HOME`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`) into the unit or plist, written mode 0600, and prints their names. Re-run `--install` after changing one.

## Runners

On first pairing the CLI asks which agent CLI to run:

- **Claude Code**: `claude -p --mcp-config <temp file> --strict-mcp-config --tools Read,Grep,Glob --allowedTools "mcp__repliqo__*" --disallowedTools "Read(**/.env)" … --permission-mode dontAsk --output-format json`, with the prompt on stdin
- **Codex** (codex-cli 0.174 or later): `codex exec --ignore-user-config --sandbox read-only --skip-git-repo-check -c features.shell_tool=false … -c mcp_servers.repliqo.url=… -c mcp_servers.repliqo.bearer_token_env_var=REPLIQO_TOKEN -`, with the prompt on stdin. It skips your `config.toml`, so your other MCP servers and Codex model setting don't apply to runs; set the model in Repliqo instead (below).
- **T3 Code**: `t3 thread start <directory> - --wait`, with the prompt on stdin, starts a thread for a conversation's first wake, titled with the email's subject. Later wakes continue it with `t3 thread send`, unless it's archived or waiting for your answer. The directory has to be a T3 Code project. The thread uses that project's model and permission mode and T3 Code's own Repliqo sign-in, so pair the agent T3 Code is signed in as. See [Security](#security): nothing is locked down here.
- **Custom command**: run through `/bin/sh -c` (`cmd.exe` on Windows) with `REPLIQO_TOKEN`, `REPLIQO_PROMPT`, `REPLIQO_MCP_URL`, `REPLIQO_CONVERSATION_ID`, `REPLIQO_REASONS`, `REPLIQO_WORKSPACE_ID` and `REPLIQO_AGENT_NAME` in the environment and the wake payload JSON on stdin.

With **Can open pull requests** on in Repliqo (Claude Code only), a note from the machine's owner that mentions the agent starts a fix run instead: `claude -p --restricted --settings <temp file> --mcp-config <temp file> --strict-mcp-config --tools Read,Grep,Glob,Edit,Write --allowedTools Edit Write mcp__repliqo__get_conversation mcp__repliqo__view_attachment mcp__repliqo__add_internal_comment mcp__repliqo__set_activity --disallowedTools "Edit(.github/**)" … --permission-mode dontAsk`, in a fresh git worktree on branch `repliqo/<id>`. The CLI then refuses changes to blocked paths, commits with hooks off, pushes, and opens a draft pull request with `gh pr create --draft`. It needs git and `gh auth login` on the machine; without them, or when the folder isn't a git repository with an `origin`, the note gets an ordinary read-only run that says why there's no pull request. The folder can also hold several repositories (like `~/repos`): a read-only run looks across them first and ends with `REPO: <folder>` to name the one to change.

Model and effort are set per machine in Repliqo (Settings → Agents → edit the agent), not here. Each wake carries them: Claude Code gets `--model` and `--effort`, Codex gets `--model` and `-c model_reasoning_effort=…`, and a custom command gets `REPLIQO_MODEL` and `REPLIQO_EFFORT`. T3 Code uses the project's own model. Left on the default, nothing is passed.

Pass `--runner` again later to switch. The same goes for `--cwd`, `--max-runs` and `--timeout`: on an existing pairing they're saved. With several agents, say which with `--agent <name>`.

### Several agents

`npx repliqo connect --add` pairs another agent. One process (and one background service) keeps a socket per agent; each agent has its own token, runner, directory and limits, and log lines start with its name. Pairings live in `connect.json`, then `connect.<agent>.json`. With the service installed, `--add` and settings changes restart it. Installing replaces CLI 0.1's per-profile services, and `--profile <name>` still works as `--agent`.

## Options

| Flag | |
|------|--|
| `--runner <claude\|codex\|t3\|custom>` | What to run on each wake |
| `--command "<cmd>"` | Command for the custom runner (implies `--runner custom`) |
| `--cwd <dir>` | Directory runs happen in |
| `--max-runs <n>` | Runs at once (default 2) |
| `--timeout <minutes>` | Stop a run after this long (default 15) |
| `--no-browser` | Don't open the sign-in or pairing page |
| `--agent <name>` | Which agent the settings flags or `--disconnect` apply to |
| `--api <url>` | API origin (also `REPLIQO_API_URL`), default `https://api.repliqo.app` |
| `--verbose` | Print agent stderr and connection details |

## Security

- Each agent's device token lives in `~/.config/repliqo/connect.json` or `connect.<agent>.json` (`%APPDATA%\repliqo` on Windows), mode 0600 in a 0700 directory. Revoke it any time with `npx repliqo connect --disconnect` or from the agent's settings in Repliqo.
- The agent gets the token only through the `REPLIQO_TOKEN` environment variable. It is never put on a command line. Claude Code's temporary MCP config holds the literal `${REPLIQO_TOKEN}` reference, not the token, and is deleted after each run.
- With Claude Code and Codex, the agent can only act through Repliqo's MCP tools. Claude Code runs with `--strict-mcp-config`, `--tools Read,Grep,Glob`, `--allowedTools "mcp__repliqo__*"` and `--permission-mode dontAsk`: it can read files in the run directory and use Repliqo, and has no shell or web access. It can't read secret files there, at any depth: `.env`, `.env.*`, `.dev.vars`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `credentials.json`, and anything in `.aws/` or `.ssh/`. Read, Grep and Glob all skip them. Codex runs without your `config.toml` (so none of your other MCP servers or plugins), with its shell, ChatGPT apps, browser and computer use, and web search turned off, in its read-only sandbox. With the shell off, a Codex run has no tool that reads a text file at all. A prompt injected through an email can at most make the agent do what its Repliqo policies already allow, and those still go through approvals.
- A T3 Code thread isn't locked down: it has the tools and permission mode of its project, which is Full access unless you changed it in T3 Code. An email could try to talk it into using the terminal or your files, so pick the project and its mode with that in mind. It never gets this machine's Repliqo token. Which thread works which conversation is kept in `t3-threads.json` next to the pairings.
- Fix runs (pull requests) add `Edit` and `Write` inside a fresh worktree only. `--restricted` skips user, project and local settings files (so a repository's hooks and anyone's allow rules) and confines file tools to the worktree; hooks are off through `--settings`; `.github`, `.claude`, `.husky`, `.vscode` and git files can't be edited. The agent never gets a shell or GitHub credentials: the CLI checks the diff, commits with `--no-verify` and `core.hooksPath` pointed at an empty folder, pushes, and opens the draft pull request itself.
- The prompt goes to Claude Code and Codex on stdin, never as an argument, so nothing Repliqo sends (it includes the agent's own name) passes through a shell. On Windows, npm's `.cmd` shims run through `cmd.exe` with fixed, quoted arguments.
- Run states sent back to Repliqo carry a short status sentence only, never the agent's output.
- The CLI's own sign-in lives in `auth.json` next to the pairings, mode 0600, and an API key is read only from `REPLIQO_API_KEY`, never from a flag, so neither ends up in shell history or process lists. Every command is an MCP tool call, so Repliqo's scopes, inbox grants, sending rules and approvals apply to it as to any agent.

## Docs

[The Repliqo CLI](https://docs.repliqo.app/mcp/cli/) covers signing in and the commands. [Run your agent on your own machine](https://docs.repliqo.app/mcp/machine/) covers pairing, runners and wakes step by step. [Wake your agent](https://docs.repliqo.app/mcp/wake/) has the wake payload and when wakes are sent.

## Development

Needs [Bun](https://bun.sh) 1.3 (CI uses 1.3.1) and Node.js 22 or newer.

```
bun install
bun run typecheck
bun test
bun run build              # dist/repliqo.mjs
bun scripts/smoke.ts       # pair, wake, run and disconnect against a mock Repliqo
```

The smoke test runs the built CLI with `HOME` and `XDG_CONFIG_HOME` in a temporary folder, so it never touches your own pairing or background service. To try the CLI against a local Repliqo API, pass `--api http://localhost:8787`.

Pushing a tag like `v0.3.5` stages that version on npm from GitHub Actions, with provenance. It goes live once a maintainer approves the staged version with 2FA.

## Reporting a vulnerability

Report a vulnerability privately through [GitHub's security advisories](https://github.com/repliqo/cli/security/advisories/new), not in a public issue.

## License

MIT, see [LICENSE](LICENSE).
