import { describe, expect, test } from "bun:test";
import { backoffDelay, parseServerMessage } from "./relay.ts";

describe("parseServerMessage", () => {
  test("wake", () => {
    expect(
      parseServerMessage(
        JSON.stringify({
          type: "wake",
          deliveryId: "dl_1",
          conversationId: "c_1",
          prompt: "go",
          payload: { data: {} },
        }),
      ),
    ).toEqual({
      type: "wake",
      deliveryId: "dl_1",
      conversationId: "c_1",
      prompt: "go",
      payload: { data: {} },
    });
  });

  test("wake carries the machine's model and effort when set", () => {
    const parse = (extra: Record<string, unknown>) =>
      parseServerMessage(
        JSON.stringify({ type: "wake", deliveryId: "dl_1", conversationId: "c_1", prompt: "go", ...extra }),
      );
    expect(parse({ model: "opus", effort: "high" })).toMatchObject({ model: "opus", effort: "high" });
    const unset = parse({ model: null, effort: null });
    expect(unset).not.toHaveProperty("model");
    expect(unset).not.toHaveProperty("effort");
  });

  test("wake carries fix mode only with a prompt", () => {
    const parse = (extra: Record<string, unknown>) =>
      parseServerMessage(
        JSON.stringify({ type: "wake", deliveryId: "dl_1", conversationId: "c_1", prompt: "go", ...extra }),
      );
    expect(parse({ fix: { prompt: "change code" } })).toMatchObject({ fix: { prompt: "change code" } });
    expect(parse({ fix: { prompt: "" } })).not.toHaveProperty("fix");
    expect(parse({ fix: true })).not.toHaveProperty("fix");
    expect(parse({})).not.toHaveProperty("fix");
  });

  test("hello, test, revoked", () => {
    expect(
      parseServerMessage(
        JSON.stringify({
          type: "hello",
          device: { id: "d", name: "Mac mini" },
          agent: { id: "a", name: "Pip" },
          workspace: { id: "w", name: "Fernbrook", slug: "fernbrook" },
        }),
      ),
    ).toEqual({
      type: "hello",
      device: { id: "d", name: "Mac mini" },
      agent: { id: "a", name: "Pip" },
      workspace: { id: "w", name: "Fernbrook", slug: "fernbrook" },
    });
    expect(parseServerMessage('{"type":"test","deliveryId":"dl_2"}')).toEqual({
      type: "test",
      deliveryId: "dl_2",
    });
    expect(parseServerMessage('{"type":"revoked"}')).toEqual({ type: "revoked" });
  });

  test("malformed or unknown messages are null", () => {
    expect(parseServerMessage("pong")).toBeNull();
    expect(parseServerMessage('{"type":"wake","deliveryId":"dl_1"}')).toBeNull();
    expect(parseServerMessage('{"type":"party"}')).toBeNull();
  });
});

test("backoffDelay doubles from 1 s to a 60 s cap with jitter", () => {
  const max = () => 1;
  const min = () => 0;
  expect(backoffDelay(0, max)).toBe(1_000);
  expect(backoffDelay(0, min)).toBe(500);
  expect(backoffDelay(3, max)).toBe(8_000);
  expect(backoffDelay(6, max)).toBe(60_000);
  expect(backoffDelay(100, max)).toBe(60_000);
  expect(backoffDelay(100, min)).toBe(30_000);
});
