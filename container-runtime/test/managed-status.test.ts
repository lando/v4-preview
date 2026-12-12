import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { managedPodmanSocketUrl } from "../src/podman/managed-invocation.ts";
import {
  MANAGED_RUNTIME_BUNDLE_MARKER,
  type ManagedProcess,
  type ManagedProcessIdentity,
  classifyManagedRuntime,
  descendsFrom,
  isManagedService,
  managedProcessPids,
} from "../src/podman/managed-status.ts";
import {
  type ManagedBundleInstall,
  hasManagedBundleEntrypoints,
  readManagedBundleInstall,
  readManagedBundleMarker,
  readManagedLinuxBundleInstall,
  readManagedProcesses,
} from "../src/podman/managed-status-io.ts";
import { parseRuntimeShutdownReceipt } from "../src/podman/runtime-shutdown.ts";

const identity: ManagedProcessIdentity = {
  socketPath: "/runtime/run/podman.sock",
  runtimeBinDirs: ["/runtime/bin", "/real/runtime/bin"],
  recordedPid: 1500,
};
const service: ManagedProcess = {
  pid: 1500,
  parentPid: 1,
  argv: ["/runtime/bin/podman", "system", "service", "--time=0", "unix:///runtime/run/podman.sock"],
};
const process = (fields: Partial<ManagedProcess>): ManagedProcess => ({
  pid: 12,
  parentPid: 1,
  argv: [],
  ...fields,
});

test.each([
  { state: "stopped", boot: "current", idle: true },
  { state: "admitted", boot: "current", idle: false },
  { state: "stopped", boot: "previous", idle: true },
  { state: "admitted", boot: "previous", idle: true },
] as const)("$state receipt from $boot boot supplies idle=$idle", ({ state, boot, idle }) => {
  const receipt = parseRuntimeShutdownReceipt(
    JSON.stringify({
      version: 1,
      data: { generation: "admission", bootId: boot, state },
    }),
  );
  const result = classifyManagedRuntime({
    state: "silent",
    bundleInstalled: true,
    livePids: [],
    receipt,
    bootId: "current",
  });
  expect(result).toMatchObject(idle ? { state: "idle" } : { _tag: "ProviderUnavailableError" });
});

test.each([
  "{",
  "{}",
  '{"version":2,"data":{"generation":"g","bootId":"old","state":"stopped"}}',
  '{"version":1,"data":{"bootId":"old","state":"stopped"}}',
])("invalid receipt supplies no idle evidence: %s", (raw) => {
  const receipt = parseRuntimeShutdownReceipt(raw);
  expect(receipt).toBeUndefined();
  expect(
    classifyManagedRuntime({
      state: "silent",
      bundleInstalled: true,
      livePids: [],
      receipt,
      bootId: "current",
    }),
  ).toMatchObject({ _tag: "ProviderUnavailableError" });
});

test.each([
  {
    name: "unreadable boot",
    bundleInstalled: true,
    livePids: [],
    bootId: undefined,
    message: "Runtime state is unknown",
  },
  { name: "live process", bundleInstalled: true, livePids: [42], bootId: "boot", message: "alive" },
  { name: "missing bundle", bundleInstalled: false, livePids: [], bootId: "boot", message: "not installed" },
])("stopped receipt cannot hide $name", ({ bundleInstalled, livePids, bootId, message }) => {
  const result = classifyManagedRuntime({
    state: "silent",
    bundleInstalled,
    livePids,
    bootId,
    receipt: { generation: "g", state: "stopped", bootId: "boot" },
  });
  expect(result).toBeInstanceOf(ProviderUnavailableError);
  expect(result.message).toContain(message);
});

test.each([
  { name: "service", processes: [service], pids: [1500] },
  {
    name: "rootless child",
    processes: [service, process({ pid: 1512, parentPid: 1500, argv: ["podman-child"] })],
    pids: [1500, 1512],
  },
  { name: "pause", processes: [process({ argv: ["/runtime/bin/podman"] })], pids: [12] },
  { name: "conmon", processes: [process({ argv: ["/runtime/bin/conmon", "-c", "abc"] })], pids: [12] },
  {
    name: "network helper under the canonical bin path",
    processes: [process({ argv: ["/real/runtime/bin/pasta", "--config-net"] })],
    pids: [12],
  },
])("a live managed $name prevents idle", ({ processes, pids }) => {
  const livePids = managedProcessPids(processes, identity);
  expect(livePids).toEqual(pids);
  const status = classifyManagedRuntime({ state: "silent", bundleInstalled: true, livePids });
  expect(status).toBeInstanceOf(ProviderUnavailableError);
  expect(status).toMatchObject({ operation: "getStatus", details: { pids } });
});

test("processes outside this data root's runtime are not managed", () => {
  const processes = [
    process({ pid: 20, argv: ["/usr/lib/systemd/systemd", "--user"] }),
    process({ pid: 21, argv: ["/other-root/runtime/bin/podman", "system", "service"] }),
    process({ pid: 22, argv: ["/runtime/binaries/podman"] }),
    process({ pid: 23, argv: ["podman", "ps"] }),
  ];
  expect(managedProcessPids(processes, identity)).toEqual([]);
});

test.each([
  { name: "rewritten argv", processes: [process({ argv: ["workload"] })] },
  { name: "empty argv", processes: [process({ argv: [] })] },
  { name: "host catatonit pause", processes: [process({ argv: ["/usr/bin/catatonit", "-P"] })] },
  { name: "foreign PID namespace or admission after the PID snapshot", processes: [] },
])("silent runtime stays unknown with $name", ({ processes }) => {
  const livePids = managedProcessPids(processes, identity);
  expect(livePids).toEqual([]);
  expect(classifyManagedRuntime({ state: "silent", bundleInstalled: true, livePids })).toMatchObject({
    _tag: "ProviderUnavailableError",
    operation: "getStatus",
  });
});

test("answering, missing bundle, and unreadable evidence retain their diagnoses", () => {
  expect(classifyManagedRuntime({ state: "answering" })).toMatchObject({ state: "running" });
  expect(classifyManagedRuntime({ state: "silent", bundleInstalled: false, livePids: [] })).toMatchObject({
    _tag: "ProviderUnavailableError",
    remediation: "Run `lando setup` to install the managed runtime.",
  });
  expect(classifyManagedRuntime({ state: "unreadable" })).toMatchObject({ _tag: "ProviderUnavailableError" });
});

let procRoot: string | undefined;
afterEach(async () => {
  if (procRoot !== undefined) await rm(procRoot, { recursive: true, force: true });
  procRoot = undefined;
});

const writeProc = async (
  root: string,
  pid: number,
  fields: { argv: string[]; uid: number; ppid: number },
) => {
  const dir = join(root, String(pid));
  await mkdir(dir);
  await writeFile(
    join(dir, "status"),
    `Name:\tx\nState:\tS (sleeping)\nPPid:\t${fields.ppid}\nUid:\t${fields.uid}\t${fields.uid}\t${fields.uid}\t${fields.uid}\n`,
  );
  await writeFile(join(dir, "cmdline"), `${fields.argv.join("\0")}\0`);
  // Non-dumpable processes (systemd --user, ssh-agent) hide their environment from their owner.
  await writeFile(join(dir, "environ"), "");
  await chmod(join(dir, "environ"), 0o000);
};

test("the user's non-dumpable processes do not hide the process inventory", async () => {
  const uid = globalThis.process.getuid?.() ?? 1000;
  procRoot = await mkdtemp(join(tmpdir(), "lando-proc-"));
  await writeProc(procRoot, 980, { argv: ["/usr/lib/systemd/systemd", "--user"], uid, ppid: 1 });
  await writeProc(procRoot, 4213, { argv: ["/runtime/bin/podman"], uid, ppid: 1 });
  await writeProc(procRoot, 4400, { argv: ["/runtime/bin/podman"], uid: uid + 1, ppid: 1 });
  const processes = await readManagedProcesses(procRoot);
  expect(processes.map(({ pid }) => pid).toSorted()).toEqual([4213, 980]);
  expect(managedProcessPids(processes, identity)).toEqual([4213]);
});

test("unreadable proc does not become an empty process inventory", async () => {
  await expect(readManagedProcesses("/no-such-lando-proc")).rejects.toMatchObject({ code: "ENOENT" });
});

test("ancestry includes the rootless service child and refuses incomplete evidence", () => {
  expect(
    descendsFrom(
      [
        { pid: 1500, parentPid: 1 },
        { pid: 1512, parentPid: 1500 },
      ],
      1512,
      1500,
    ),
  ).toBe(true);
  expect(descendsFrom([{ pid: 1512, parentPid: 999 }], 1512, 1500)).toBeUndefined();
  expect(descendsFrom([{ pid: 1512, parentPid: 1 }], 1512, 1500)).toBe(false);
});

test("isManagedService matches both percent-encoded and legacy raw unix:// socket paths", () => {
  const specialSocket = "/data/100% my#dir/café/podman.sock";
  const encodedUrl = managedPodmanSocketUrl(specialSocket);
  expect(encodedUrl).toBe("unix:///data/100%25%20my%23dir/caf%C3%A9/podman.sock");
  expect(isManagedService(["/bin/podman", "system", "service", "--time=0", encodedUrl], specialSocket)).toBe(
    true,
  );
  expect(
    isManagedService(
      ["/bin/podman", "system", "service", "--time=0", `unix://${specialSocket}`],
      specialSocket,
    ),
  ).toBe(true);
  expect(
    isManagedService(
      ["/bin/podman", "system", "service", "--time=0", "unix:///other/podman.sock"],
      specialSocket,
    ),
  ).toBe(false);
  expect(isManagedService(["/bin/podman", "ps", encodedUrl], specialSocket)).toBe(false);
});

test("readManagedLinuxBundleInstall validates marker, executable binary, absence, and surfaces I/O errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-bundle-install-"));
  const binDir = join(root, "bin");
  const markerPath = join(binDir, MANAGED_RUNTIME_BUNDLE_MARKER);
  const podmanPath = join(binDir, "podman");
  try {
    expect(await readManagedLinuxBundleInstall(join(root, "missing"))).toEqual({ installed: false });

    const fileAsDir = join(root, "not-a-dir");
    await writeFile(fileAsDir, "x");
    expect(await readManagedLinuxBundleInstall(fileAsDir)).toEqual({ installed: false });

    await mkdir(binDir);
    await writeFile(markerPath, "1.2.3\n");
    expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: false });

    await writeFile(podmanPath, "#!/bin/sh\n");
    if (globalThis.process.platform !== "win32") {
      await chmod(podmanPath, 0o644);
      expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: false });
    }

    await chmod(podmanPath, 0o755);
    if (globalThis.process.platform !== "win32") {
      expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: true, version: "1.2.3" });
    }

    const altBin = join(root, "alt-podman");
    await writeFile(altBin, "#!/bin/sh\n");
    await chmod(altBin, 0o755);
    if (globalThis.process.platform !== "win32") {
      expect(await readManagedLinuxBundleInstall(binDir, altBin)).toEqual({
        installed: true,
        version: "1.2.3",
      });
    }

    await writeFile(markerPath, "   \n\t ");
    expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: false });

    await rm(markerPath);
    expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: false });

    await mkdir(markerPath);
    await expect(readManagedLinuxBundleInstall(binDir)).rejects.toMatchObject({ code: "EISDIR" });
    await rm(markerPath, { recursive: true });

    await writeFile(markerPath, "1.2.3\n");
    await rm(podmanPath);
    await mkdir(podmanPath);
    expect(await readManagedLinuxBundleInstall(binDir)).toEqual({ installed: false });
    await rm(podmanPath, { recursive: true });

    if (globalThis.process.platform !== "win32" && globalThis.process.getuid?.() !== 0) {
      await writeFile(podmanPath, "#!/bin/sh\n");
      await chmod(podmanPath, 0o755);
      await chmod(markerPath, 0o000);
      await expect(readManagedLinuxBundleInstall(binDir)).rejects.toMatchObject({ code: "EACCES" });
    }
  } finally {
    await chmod(markerPath, 0o644).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("readManagedBundleMarker returns trimmed version, handles absence/blank, and surfaces I/O errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-bundle-marker-"));
  const binDir = join(root, "bin");
  const markerPath = join(binDir, MANAGED_RUNTIME_BUNDLE_MARKER);
  try {
    expect(await readManagedBundleMarker(join(root, "missing"))).toBeUndefined();

    const fileAsDir = join(root, "not-a-dir");
    await writeFile(fileAsDir, "x");
    expect(await readManagedBundleMarker(fileAsDir)).toBeUndefined();

    await mkdir(binDir);
    expect(await readManagedBundleMarker(binDir)).toBeUndefined();

    await writeFile(markerPath, "   \n\t ");
    expect(await readManagedBundleMarker(binDir)).toBeUndefined();

    await writeFile(markerPath, "  2.4.0-rc.1 \n");
    expect(await readManagedBundleMarker(binDir)).toBe("2.4.0-rc.1");

    await rm(markerPath);
    await mkdir(markerPath);
    await expect(readManagedBundleMarker(binDir)).rejects.toMatchObject({ code: "EISDIR" });
    await rm(markerPath, { recursive: true });

    if (globalThis.process.platform !== "win32" && globalThis.process.getuid?.() !== 0) {
      await writeFile(markerPath, "2.4.0\n");
      await chmod(markerPath, 0o000);
      await expect(readManagedBundleMarker(binDir)).rejects.toMatchObject({ code: "EACCES" });
    }
  } finally {
    await chmod(markerPath, 0o644).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("hasManagedBundleEntrypoints checks POSIX executables and Windows helper binaries and surfaces I/O errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-bundle-entrypoints-"));
  const posixBinDir = join(root, "posix-bin");
  const winBinDir = join(root, "win-bin");
  const lockedDir = join(root, "locked");
  try {
    expect(await hasManagedBundleEntrypoints(join(root, "missing"), "linux")).toBe(false);
    expect(await hasManagedBundleEntrypoints(join(root, "missing"), "darwin")).toBe(false);
    expect(await hasManagedBundleEntrypoints(join(root, "missing"), "win32")).toBe(false);

    const fileAsDir = join(root, "not-a-dir");
    await writeFile(fileAsDir, "x");
    expect(await hasManagedBundleEntrypoints(fileAsDir, "linux")).toBe(false);
    expect(await hasManagedBundleEntrypoints(fileAsDir, "win32")).toBe(false);

    await mkdir(posixBinDir);
    const podmanPath = join(posixBinDir, "podman");
    expect(await hasManagedBundleEntrypoints(posixBinDir, "linux")).toBe(false);
    expect(await hasManagedBundleEntrypoints(posixBinDir, "darwin")).toBe(false);

    await writeFile(podmanPath, "#!/bin/sh\n");
    if (globalThis.process.platform !== "win32") {
      await chmod(podmanPath, 0o644);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "linux")).toBe(false);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "darwin")).toBe(false);

      await chmod(podmanPath, 0o755);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "linux")).toBe(true);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "darwin")).toBe(true);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "wsl")).toBe(true);
    }

    await rm(podmanPath);
    await mkdir(podmanPath);
    expect(await hasManagedBundleEntrypoints(posixBinDir, "linux")).toBe(false);
    await rm(podmanPath, { recursive: true });

    const altPosixBin = join(root, "alt-podman");
    await writeFile(altPosixBin, "#!/bin/sh\n");
    await chmod(altPosixBin, 0o755);
    if (globalThis.process.platform !== "win32") {
      expect(await hasManagedBundleEntrypoints(posixBinDir, "darwin", altPosixBin)).toBe(true);
      expect(await hasManagedBundleEntrypoints(posixBinDir, "linux", join(root, "no-such-bin"))).toBe(false);
    }

    await mkdir(winBinDir);
    const winPodman = join(winBinDir, "podman.exe");
    const gvproxy = join(winBinDir, "gvproxy.exe");
    const sshproxy = join(winBinDir, "win-sshproxy.exe");

    await writeFile(winPodman, "podman");
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32")).toBe(false);

    await writeFile(gvproxy, "gvproxy");
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32")).toBe(false);

    await writeFile(sshproxy, "win-sshproxy");
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32")).toBe(true);

    // Custom podmanBin still requires gvproxy.exe and win-sshproxy.exe in runtimeBinDir
    const altWinPodman = join(root, "alt-podman.exe");
    await writeFile(altWinPodman, "alt-podman");
    await rm(winPodman);
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32")).toBe(false);
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32", altWinPodman)).toBe(true);
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32", join(root, "missing.exe"))).toBe(false);

    await rm(sshproxy);
    expect(await hasManagedBundleEntrypoints(winBinDir, "win32", altWinPodman)).toBe(false);

    if (globalThis.process.platform !== "win32" && globalThis.process.getuid?.() !== 0) {
      await mkdir(lockedDir);
      await chmod(lockedDir, 0o000);
      await expect(hasManagedBundleEntrypoints(lockedDir, "linux")).rejects.toMatchObject({ code: "EACCES" });
      await expect(hasManagedBundleEntrypoints(lockedDir, "win32")).rejects.toMatchObject({ code: "EACCES" });
    }
  } finally {
    await chmod(lockedDir, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("readManagedBundleInstall validates marker and platform entrypoints across linux, darwin, wsl, and win32", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-bundle-install-platforms-"));
  const posixBinDir = join(root, "posix-bin");
  const winBinDir = join(root, "win-bin");
  const posixMarker = join(posixBinDir, MANAGED_RUNTIME_BUNDLE_MARKER);
  const winMarker = join(winBinDir, MANAGED_RUNTIME_BUNDLE_MARKER);
  try {
    await mkdir(posixBinDir);
    await writeFile(posixMarker, "3.1.0\n");
    const podmanPath = join(posixBinDir, "podman");
    await writeFile(podmanPath, "#!/bin/sh\n");
    await chmod(podmanPath, 0o755);

    if (globalThis.process.platform !== "win32") {
      const linuxInstall: ManagedBundleInstall = await readManagedBundleInstall(posixBinDir, "linux");
      expect(linuxInstall).toEqual({ installed: true, version: "3.1.0" });
      expect(await readManagedBundleInstall(posixBinDir, "darwin")).toEqual({
        installed: true,
        version: "3.1.0",
      });
      expect(await readManagedBundleInstall(posixBinDir, "wsl")).toEqual({
        installed: true,
        version: "3.1.0",
      });
    }
    expect(await readManagedBundleInstall(posixBinDir, "win32")).toEqual({ installed: false });

    await mkdir(winBinDir);
    await writeFile(winMarker, "3.1.0\n");
    await writeFile(join(winBinDir, "podman.exe"), "podman");
    await writeFile(join(winBinDir, "gvproxy.exe"), "gvproxy");
    expect(await readManagedBundleInstall(winBinDir, "win32")).toEqual({ installed: false });

    await writeFile(join(winBinDir, "win-sshproxy.exe"), "win-sshproxy");
    expect(await readManagedBundleInstall(winBinDir, "win32")).toEqual({
      installed: true,
      version: "3.1.0",
    });

    const altWinPodman = join(root, "custom-podman.exe");
    await writeFile(altWinPodman, "custom-podman");
    await rm(join(winBinDir, "podman.exe"));
    expect(await readManagedBundleInstall(winBinDir, "win32")).toEqual({ installed: false });
    expect(await readManagedBundleInstall(winBinDir, "win32", altWinPodman)).toEqual({
      installed: true,
      version: "3.1.0",
    });

    await rm(winMarker);
    expect(await readManagedBundleInstall(winBinDir, "win32", altWinPodman)).toEqual({ installed: false });

    await mkdir(winMarker);
    await expect(readManagedBundleInstall(winBinDir, "win32")).rejects.toMatchObject({ code: "EISDIR" });
    await rm(winMarker, { recursive: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
