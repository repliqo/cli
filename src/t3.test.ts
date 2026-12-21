import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkT3, findT3, loadThreads, rememberThread, runT3, threadTitle } from "./t3.ts";

const wake = {
  deliveryId: "dl_1",
  conversationId: "conv_1",
  prompt: "Repliqo woke you.\nRead it.",
  payload: { data: { reasons: ["assigned"], conversation: { subject: "Refund" } } },
};

describe("threadTitle", () => {
  test("the subject, without what a shell or terminal would act on", () => {
    expect(threadTitle(wake.payload)).toBe("Refund");
    expect(threadTitle({ data: { conversation: { subject: '50%\u001b[31m "off"\r\nnow\u202e' } } })).toBe(
      "50 [31m off now",
    );
    expect(threadTitle({ data: { conversation: { subject: null } } })).toBe("Repliqo");
  });
});

describe("threads file", () => {
  test("keeps the newest thread per conversation, and survives a damaged file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "repliqo-t3-"));
    const file = path.join(dir, "t3-threads.json");
    try {
      expect(loadThreads(file)).toEqual({});
      rememberThread(file, "a:1", "t1");
      rememberThread(file, "a:2", "t2");
      rememberThread(file, "a:1", "t3");
      expect(Object.entries(loadThreads(file))).toEqual([
        ["a:2", "t2"],
        ["a:1", "t3"],
      ]);
      writeFileSync(file, "{");
      expect(loadThreads(file)).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A stand-in t3 that logs its arguments and stdin. The scripts are POSIX shell.
describe.skipIf(process.platform === "win32")("runT3", () => {
  let dir: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "repliqo-t3-"));
    mkdirSync(path.join(dir, "bin"));
    process.env.PATH = `${path.join(dir, "bin")}:${originalPath}`;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeT3(options: { show?: string; run?: string }) {
    const file = path.join(dir, "bin", "t3");
    writeFileSync(
      file,
      `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$2" in
  show) ${options.show ?? "exit 1"} ;;
  list) exit 0 ;;
  *) cat > "${dir}/stdin"; env > "${dir}/env"; ${options.run ?? "echo 'Thread t_new' >&2; echo 'All done.'"} ;;
esac
`,
    );
    chmodSync(file, 0o755);
  }
  const threadsFile = () => path.join(dir, "t3-threads.json");
  const calls = () => readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
  const run = (timeoutMinutes = 1) =>
    runT3({ agent: { id: "u_pip", name: "Pip" }, cwd: dir, timeoutMinutes }, wake, {
      verbose: false,
      signal: new AbortController().signal,
      threadsFile: threadsFile(),
    });
  const showing = (thread: { archived: boolean; pendingRequestCount: number }) =>
    `echo '${JSON.stringify({ thread })}'`;

  test("starts a thread for a new conversation, prompt on stdin and no token", async () => {
    fakeT3({});
    expect(await run()).toEqual({ ok: true, summary: "All done." });
    expect(calls()).toEqual([`thread start ${dir} - --wait --title=Refund`]);
    expect(readFileSync(path.join(dir, "stdin"), "utf8")).toBe(wake.prompt);
    expect(readFileSync(path.join(dir, "env"), "utf8")).not.toContain("REPLIQO_TOKEN");
    expect(loadThreads(threadsFile())).toEqual({ "u_pip:conv_1": "t_new" });
  });

  test("continues the conversation's thread", async () => {
    rememberThread(threadsFile(), "u_pip:conv_1", "t_old");
    fakeT3({ show: showing({ archived: false, pendingRequestCount: 0 }), run: "echo ok" });
    expect(await run()).toEqual({ ok: true, summary: "ok" });
    expect(calls()).toEqual(["thread show t_old --json --messages=0", "thread send t_old - --wait"]);
  });

  test("starts over when the thread is archived or gone", async () => {
    for (const show of [showing({ archived: true, pendingRequestCount: 0 }), "exit 1"]) {
      rememberThread(threadsFile(), "u_pip:conv_1", "t_old");
      fakeT3({ show });
      expect((await run()).ok).toBe(true);
      expect(calls().at(-1)).toStartWith("thread start ");
      expect(loadThreads(threadsFile())).toEqual({ "u_pip:conv_1": "t_new" });
    }
  });

  test("never sends a wake to a thread that's waiting for an answer", async () => {
    rememberThread(threadsFile(), "u_pip:conv_1", "t_old");
    fakeT3({ show: showing({ archived: false, pendingRequestCount: 1 }) });
    expect(await run()).toEqual({
      ok: false,
      error: "T3 Code is waiting for your answer in this conversation's thread.",
    });
    expect(calls()).toHaveLength(1);
  });

  test("says what went wrong, and remembers a thread that started", async () => {
    fakeT3({ run: "echo 'Thread t_new' >&2; exit 2" });
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining("your answer") });
    expect(loadThreads(threadsFile())).toEqual({ "u_pip:conv_1": "t_new" });

    fakeT3({ run: "echo 'Thread t_new' >&2; exec sleep 5" });
    expect(await run(0.005)).toMatchObject({ ok: false, error: expect.stringContaining("still working") });

    rmSync(threadsFile());
    fakeT3({ run: "exit 1" });
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining("couldn't start a thread") });
  });

  test("a test wake only lists the project's threads", async () => {
    fakeT3({});
    expect((await checkT3(dir)).ok).toBe(true);
    expect(calls()).toEqual([`thread list --project=${dir}`]);
  });

  test("finds the desktop app's command when t3 isn't on PATH", () => {
    fakeT3({});
    const home = path.join(dir, "home");
    mkdirSync(path.join(home, ".t3", "bin"), { recursive: true });
    const command = path.join(home, ".t3", "bin", "t3");
    writeFileSync(command, "#!/bin/sh\n");
    chmodSync(command, 0o755);
    expect(findT3({ PATH: "/nowhere" }, home)).toBe(command);
    expect(findT3({ PATH: "/nowhere" }, dir)).toBeNull();
  });
});
