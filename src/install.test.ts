import { expect, test } from "bun:test";
import { launchdPlist, systemdUnit } from "./install.ts";

test("launchd plist", () => {
  const plist = launchdPlist({
    label: "app.repliqo.connect.work",
    programArguments: [
      "/usr/local/bin/node",
      "/Users/me/.config/repliqo/bin/repliqo.mjs",
      "connect",
      "--profile",
      "work",
    ],
    logFile: "/Users/me/.config/repliqo/connect.work.log",
    env: { PATH: "/opt/homebrew/bin:/usr/bin", REPLIQO_SERVICE: "1" },
  });
  expect(plist).toContain("<string>app.repliqo.connect.work</string>");
  expect(plist).toContain(`  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/me/.config/repliqo/bin/repliqo.mjs</string>
    <string>connect</string>
    <string>--profile</string>
    <string>work</string>
  </array>`);
  expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
  expect(plist).toContain("<key>KeepAlive</key>");
  expect(plist).toContain(
    "<key>StandardOutPath</key>\n  <string>/Users/me/.config/repliqo/connect.work.log</string>",
  );
  expect(plist).toContain(
    "<key>StandardErrorPath</key>\n  <string>/Users/me/.config/repliqo/connect.work.log</string>",
  );
  expect(plist).toContain("<key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin</string>");
});

test("launchd plist escapes XML", () => {
  const plist = launchdPlist({
    label: "app.repliqo.connect",
    programArguments: ["/Users/Tom & Jerry/node"],
    logFile: "/tmp/<log>",
    env: {},
  });
  expect(plist).toContain("<string>/Users/Tom &amp; Jerry/node</string>");
  expect(plist).toContain("<string>/tmp/&lt;log&gt;</string>");
});

test("systemd unit", () => {
  const unit = systemdUnit({
    description: "Repliqo Connect (work)",
    execStart: ["/usr/bin/node", "/home/me/.config/repliqo/bin/repliqo.mjs", "connect", "--profile", "work"],
    logFile: "/home/me/.config/repliqo/connect.work.log",
    env: { PATH: "/usr/local/bin:/usr/bin", REPLIQO_SERVICE: "1" },
  });
  expect(unit).toContain("Description=Repliqo Connect (work)");
  expect(unit).toContain(
    'ExecStart="/usr/bin/node" "/home/me/.config/repliqo/bin/repliqo.mjs" "connect" "--profile" "work"',
  );
  expect(unit).toContain('Environment="PATH=/usr/local/bin:/usr/bin"');
  expect(unit).toContain('Environment="REPLIQO_SERVICE=1"');
  expect(unit).toContain("Restart=on-failure");
  expect(unit).toContain("StandardOutput=append:/home/me/.config/repliqo/connect.work.log");
  expect(unit).toContain("WantedBy=default.target");
});

test("systemd unit escapes quotes, percent and dollar", () => {
  const unit = systemdUnit({
    description: "x",
    execStart: ['/opt/my "node"', "/a%b/$c"],
    logFile: "/tmp/log",
    env: { PATH: "/a%b" },
  });
  expect(unit).toContain('ExecStart="/opt/my \\"node\\"" "/a%%b/$$c"');
  expect(unit).toContain('Environment="PATH=/a%%b"');
});
