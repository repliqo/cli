import { describe, expect, test } from "bun:test";
import path from "node:path";
import { configDir, newPairingFile, normalizeApiOrigin } from "./config.ts";

describe("configDir", () => {
  test("uses XDG_CONFIG_HOME when it's absolute", () => {
    expect(configDir({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/me")).toBe("/xdg/repliqo");
  });

  test("ignores a relative XDG_CONFIG_HOME", () => {
    expect(configDir({ XDG_CONFIG_HOME: "rel" }, "linux", "/home/me")).toBe(
      "/home/me/.config/repliqo",
    );
  });

  test("defaults to ~/.config on macOS and Linux", () => {
    expect(configDir({}, "darwin", "/Users/me")).toBe("/Users/me/.config/repliqo");
    expect(configDir({}, "linux", "/home/me")).toBe("/home/me/.config/repliqo");
  });

  test("uses %APPDATA% on Windows", () => {
    expect(configDir({ APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32", "C:\\Users\\me")).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\repliqo",
    );
    expect(configDir({}, "win32", "C:\\Users\\me")).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\repliqo",
    );
  });
});

test("newPairingFile: connect.json first, then one file per agent name", () => {
  const dir = "/c/repliqo";
  const at = (name: string) => path.join(dir, name);
  expect(newPairingFile(dir, [], "Pip")).toBe(at("connect.json"));
  expect(newPairingFile(dir, [at("connect.json")], "Support Bot!")).toBe(at("connect.support-bot.json"));
  expect(newPairingFile(dir, [at("connect.json"), at("connect.pip.json")], "Pip")).toBe(
    at("connect.pip-2.json"),
  );
  expect(newPairingFile(dir, [at("connect.json")], "🤖")).toBe(at("connect.agent.json"));
});

test("normalizeApiOrigin keeps only the origin", () => {
  expect(normalizeApiOrigin("https://api.repliqo.app/")).toBe("https://api.repliqo.app");
  expect(normalizeApiOrigin("http://localhost:8787/v1")).toBe("http://localhost:8787");
});
