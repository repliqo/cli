import { describe, expect, test } from "bun:test";
import { parseCliArgs } from "./args.ts";

describe("parseCliArgs", () => {
  test("no arguments shows help", () => {
    expect(parseCliArgs([]).command).toBe("help");
  });

  test("connect with defaults", () => {
    expect(parseCliArgs(["connect"])).toEqual({
      command: "connect",
      add: false,
      disconnect: false,
      json: false,
      install: false,
      uninstall: false,
      openBrowser: true,
      verbose: false,
      runner: undefined,
      customCommand: undefined,
      cwd: undefined,
      maxRuns: undefined,
      timeoutMinutes: undefined,
      agent: undefined,
      api: undefined,
    });
  });

  test("connect with every flag", () => {
    const options = parseCliArgs([
      "connect",
      "--install",
      "--no-browser",
      "--verbose",
      "--runner",
      "codex",
      "--cwd",
      "/srv/app",
      "--max-runs=3",
      "--timeout",
      "30",
      "--add",
      "--agent",
      "Support bot",
      "--api",
      "http://localhost:8787/",
    ]);
    expect(options).toMatchObject({
      command: "connect",
      install: true,
      openBrowser: false,
      verbose: true,
      runner: "codex",
      cwd: "/srv/app",
      maxRuns: 3,
      timeoutMinutes: 30,
      add: true,
      agent: "Support bot",
      api: "http://localhost:8787",
    });
  });

  test("--command implies the custom runner", () => {
    expect(parseCliArgs(["connect", "--command", "./run-agent.sh"])).toMatchObject({
      runner: "custom",
      customCommand: "./run-agent.sh",
    });
  });

  test("--profile from CLI 0.1 still picks an agent", () => {
    expect(parseCliArgs(["connect", "--profile", "work"]).agent).toBe("work");
  });

  test("sign-in commands", () => {
    expect(parseCliArgs(["login", "--no-browser"])).toMatchObject({ command: "login", openBrowser: false });
    expect(parseCliArgs(["whoami"]).command).toBe("whoami");
    expect(parseCliArgs(["workspace"]).target).toBeUndefined();
    expect(parseCliArgs(["workspace", "fernbrook"])).toMatchObject({ command: "workspace", target: "fernbrook" });
  });

  test("tools and help take one argument", () => {
    expect(parseCliArgs(["tools", "conversation", "--json"])).toMatchObject({ command: "tools", target: "conversation", json: true });
    expect(parseCliArgs(["help", "send_reply"])).toMatchObject({ command: "help", target: "send_reply" });
    expect(parseCliArgs(["help"]).target).toBeUndefined();
  });

  test("connect --disconnect replaces logout for the machine", () => {
    expect(parseCliArgs(["connect", "--disconnect", "--agent", "Pip"])).toMatchObject({
      command: "connect",
      disconnect: true,
      agent: "Pip",
    });
  });

  test("--help and --version win over the command", () => {
    expect(parseCliArgs(["status", "--help"]).command).toBe("help");
    expect(parseCliArgs(["-v"]).command).toBe("version");
  });

  test.each([
    [["deploy"], /Unknown command/],
    [["connect", "extra"], /Unexpected argument/],
    [["workspace", "a", "b"], /Unexpected argument "b"/],
    [["logout", "--disconnect"], /only works with connect/],
    [["connect", "--disconnect", "--install"], /can't be combined/],
    [["connect", "--bogus"], /^Unknown option '--bogus'\.$/],
    [["connect", "--runner", "gemini"], /--runner must be/],
    [["connect", "--runner", "claude", "--command", "x"], /only works with --runner custom/],
    [["connect", "--command", "  "], /can't be empty/],
    [["connect", "--install", "--uninstall"], /either --install or --uninstall/],
    [["connect", "--max-runs", "0"], /--max-runs needs a whole number/],
    [["connect", "--timeout", "1.5"], /--timeout needs a whole number/],
    [["connect", "--agent", " "], /--agent can't be empty/],
    [["connect", "--api", "ftp://example.com"], /must be http\(s\)/],
    [["connect", "--api", "not a url"], /isn't a valid Repliqo API URL/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCliArgs(argv)).toThrow(message);
  });
});
