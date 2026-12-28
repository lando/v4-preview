// Node is only used by the test to run the existing TypeScript oracle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  joinFor,
  normalizeHostPlatform,
  platformDefaults,
} from "../../../paths/src/paths-platform.ts";

const [exe, temp] = process.argv.slice(2);
if (process.platform !== "win32") {
  const notices = join(dirname(exe), "licenses", "blood");
  for (const path of [exe, dirname(exe), dirname(notices), notices]) {
    assert.equal(statSync(path).mode & 0o777, 0o755, path);
  }
  assert.equal(statSync(join(notices, "LICENSE")).mode & 0o777, 0o644);
}

let count = 0;
function check(args, env, stdout, status = 0, stderr = "") {
  // Keep only OS boot variables. All Lando input comes from this fixture.
  const child = spawnSync(exe, args, {
    cwd: temp,
    input: args[2] === "child" ? "parent input" : undefined,
    env: { SystemRoot: process.env.SystemRoot, ...env },
    timeout: 15000,
    maxBuffer: 3 * 1024 * 1024,
    encoding: "utf8",
  });
  if (child.error) throw child.error;
  const label = JSON.stringify(args);
  assert.equal(child.status, status, label);
  assert.equal(child.stdout, stdout, label);
  if (stderr instanceof RegExp) assert.match(child.stderr, stderr, label);
  else assert.equal(child.stderr, stderr, label);
  count++;
}

const hosts = { linux: "Linux", win32: "Win32", darwin: "Darwin", wsl: "Wsl" };
for (const env of [{}, { WSL_DISTRO_NAME: "" }, { WSL_INTEROP: "1" }]) {
  check([], env, `Host.${hosts[normalizeHostPlatform({ env })]}\n`);
}
for (const name of ["linux", "wsl", "darwin", "win32", "freebsd"]) {
  const os = normalizeHostPlatform({ platform: name });
  for (const env of [
    {},
    { HOME: "", USERPROFILE: "unused" },
    { HOME: "/some place/å", APPDATA: "", XDG_CACHE_HOME: "" },
    { USERPROFILE: "D:\\Users\\One Two" },
    { APPDATA: "R:/A", LOCALAPPDATA: "L:/B", PROGRAMDATA: "S:/C" },
    { XDG_CONFIG_HOME: "/cfg/", XDG_CACHE_HOME: "/cache", XDG_DATA_HOME: "/data" },
  ]) {
    const roots = platformDefaults(os, { env });
    check(["roots", name], env, Object.values(roots).join("\n") + "\n");
  }
  for (const parts of [
    [], ["/"], ["", "", "a"], ["/", "//b/", "c"], ["a//b", "\\tail\\"],
    ["\\\\server\\share\\", "a b", "é"], ["D:\\", "/a//", "../b", ""],
  ]) {
    check(["join", name, ...parts], {}, joinFor(os)(...parts) + "\n");
  }
}
const cwd = join(temp, "child dir");
mkdirSync(cwd);
writeFileSync(join(cwd, "marker file"), "ok");
const words = ["two words", "", 'a"b', "space and slash\\", "café", "$HOME", "&", "*"];
check(["run", cwd, "child", ...words], { PROBE: "parent", PARENT_ONLY: "synthetic" }, words.join("\n") + "\n", 17, "child stderr\n");
check(["run", cwd, "missing"], {}, "", 5);
check(["run", cwd, "relative"], {}, "", 13);
check(["run", ".", "child"], {}, "", 13);
check(["run", cwd, "zero"], {}, "", 13);
check(["run", cwd, "wait"], {}, "", 8);
const exact = "é".repeat(524288);
check(["run", cwd, "emit", "exact"], {}, exact, 23, exact);
for (const channel of ["stdout", "stderr"]) {
  check(["run", cwd, "emit", channel], {}, "", 14,
    `Private capture exceeded the 1048576-byte ${channel} limit.\n`);
}
// The last stderr chunk may still be in the pipe when stdout crosses its cap.
check(["run", cwd, "emit", "both"], {}, "", 14,
  /^Private capture exceeded the 1048576-byte (stdout|per-channel) limit\.\n$/);
console.log(`${count} compiled probe cases passed on ${process.platform} ${process.arch}`);
