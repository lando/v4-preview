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
    env: { SystemRoot: process.env.SystemRoot, ...env },
    timeout: 15000,
    encoding: "utf8",
  });
  if (child.error) throw child.error;
  assert.deepEqual([child.status, child.stdout, child.stderr], [status, stdout, stderr], JSON.stringify(args));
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
check([exe, cwd, "child", ...words], { PROBE: "parent" }, words.join("\n") + "\n", 17, "child stderr\n");
check([join(temp, "missing.exe"), cwd], {}, "", 5);
const bulk = ("x".repeat(4096) + "\n").repeat(32);
check([exe, cwd, "bulk"], {}, bulk, 0, bulk);
check([exe, cwd, "wait"], {}, "", 8);
console.log(`${count} compiled probe cases passed on ${process.platform} ${process.arch}`);
