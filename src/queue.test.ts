import { describe, expect, test } from "bun:test";
import { RunQueue, type Wake } from "./queue.ts";

function wake(deliveryId: string, conversationId: string): Wake {
  return { deliveryId, conversationId, prompt: "go", payload: null };
}

/** A queue whose runs finish only when the test says so. */
function harness(maxRuns: number) {
  const started: string[] = [];
  const superseded: string[] = [];
  const finishers = new Map<string, () => void>();
  const queue = new RunQueue(
    maxRuns,
    (w) =>
      new Promise<void>((resolve) => {
        started.push(w.deliveryId);
        finishers.set(w.deliveryId, resolve);
      }),
    (w) => superseded.push(w.deliveryId),
  );
  const finish = async (deliveryId: string) => {
    finishers.get(deliveryId)?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { queue, started, superseded, finish };
}

describe("RunQueue", () => {
  test("runs at most maxRuns at once, in arrival order", async () => {
    const { queue, started, finish } = harness(2);
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c2"));
    queue.add(wake("d3", "c3"));
    expect(started).toEqual(["d1", "d2"]);
    expect(queue.pendingCount).toBe(1);
    await finish("d1");
    expect(started).toEqual(["d1", "d2", "d3"]);
  });

  test("one run per conversation; a wake for a running conversation waits", async () => {
    const { queue, started, superseded, finish } = harness(2);
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c1"));
    expect(started).toEqual(["d1"]);
    expect(superseded).toEqual([]);
    await finish("d1");
    expect(started).toEqual(["d1", "d2"]);
  });

  test("keeps only the newest pending wake per conversation", async () => {
    const { queue, started, superseded, finish } = harness(1);
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c1"));
    queue.add(wake("d3", "c1"));
    expect(superseded).toEqual(["d2"]);
    expect(queue.pendingCount).toBe(1);
    await finish("d1");
    expect(started).toEqual(["d1", "d3"]);
  });

  test("a superseded conversation keeps its place in line", async () => {
    const { queue, started, finish } = harness(1);
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c2"));
    queue.add(wake("d3", "c3"));
    queue.add(wake("d4", "c2"));
    await finish("d1");
    expect(started).toEqual(["d1", "d4"]);
    await finish("d4");
    expect(started).toEqual(["d1", "d4", "d3"]);
  });

  test("a redelivered wake is a duplicate, not a supersede", () => {
    const { queue, superseded } = harness(1);
    expect(queue.add(wake("d1", "c1"))).toBe("queued");
    expect(queue.add(wake("d1", "c1"))).toBe("duplicate");
    queue.add(wake("d2", "c1"));
    expect(queue.add(wake("d2", "c1"))).toBe("duplicate");
    expect(superseded).toEqual([]);
  });

  test("a failing run frees its slot", async () => {
    const started: string[] = [];
    const queue = new RunQueue(
      1,
      async (w) => {
        started.push(w.deliveryId);
        throw new Error("boom");
      },
      () => {},
    );
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c2"));
    await queue.idle();
    expect(started).toEqual(["d1", "d2"]);
  });

  test("stop returns pending wakes and starts nothing new", async () => {
    const { queue, started, finish } = harness(1);
    queue.add(wake("d1", "c1"));
    queue.add(wake("d2", "c2"));
    expect(queue.stop().map((w) => w.deliveryId)).toEqual(["d2"]);
    await finish("d1");
    await queue.idle();
    expect(started).toEqual(["d1"]);
    expect(queue.runningCount).toBe(0);
  });
});
