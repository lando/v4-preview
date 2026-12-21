import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  type PrivateEngineScope,
  inspectPrivateEngine,
  resetLinuxRuntime,
} from "../../src/install/private-engine.ts";
import { UninstallRelocatedStorageError } from "../../src/install/relocated-storage-refusal.ts";
import { UninstallResourceCleanupError } from "../../src/install/uninstall-cleanup-error.ts";
import type { UninstallRuntime, UninstallRuntimeSeams } from "../../src/install/uninstall-runtime.ts";

const makeFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "lando-private-engine-"));
  const userDataRoot = join(root, "data");
  const runtimeDir = join(userDataRoot, "runtime");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  mkdirSync(join(runtimeDir, "storage"), { recursive: true });
  const cmd = join(runtimeDir, "bin", "podman");
  writeFileSync(cmd, "fixture");
  const calls: string[][] = [];
  let respond: (
    args: readonly string[],
  ) => Promise<{ readonly stdout: string }> | { readonly stdout: string } = () => ({ stdout: "" });
  const runtime: UninstallRuntime = {
    cmd,
    providerId: "lando",
    managedSpawn: "linux",
    runtimeDir,
    endpoint: join(runtimeDir, "run", "podman.sock"),
    argsPrefix: [],
  };
  const seams: UninstallRuntimeSeams = {
    prepareRuntimeDir: () => Effect.succeed(join(root, "private-xdg")),
  };
  const exec = async (_file: string, args: readonly string[]) => {
    calls.push([...args]);
    return respond(args);
  };
  return {
    root,
    userDataRoot,
    runtimeDir,
    runtime,
    seams,
    calls,
    exec,
    setRespond: (next: typeof respond) => {
      respond = next;
    },
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
};

const ids = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`).join("\n");

test("inspectPrivateEngine counts all five resource kinds in one parallel batch", async () => {
  using f = makeFixture();
  f.setRespond((args) => {
    if (args[0] === "ps") return { stdout: `${ids("c", 3)}\n` };
    if (args[0] === "pod" && args[1] === "ps") return { stdout: `${ids("p", 2)}\n` };
    if (args[0] === "volume") return { stdout: `${ids("v", 4)}\n` };
    if (args[0] === "network") return { stdout: `${ids("n", 5)}\n` };
    if (args[0] === "images") return { stdout: `${ids("i", 6)}\n` };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  const scope: PrivateEngineScope = await inspectPrivateEngine({
    exec: f.exec,
    runtime: f.runtime,
    seams: f.seams,
  });
  expect(scope).toEqual({
    provider: "lando",
    placement: "linux-runtime",
    endpoint: join(f.runtimeDir, "run", "podman.sock"),
    inspection: {
      status: "inspected",
      counts: { container: 3, pod: 2, volume: 4, network: 5, image: 6 },
    },
  });
  expect(f.calls).toHaveLength(5);
  expect(f.calls.map((args) => args.join(" ")).sort()).toEqual(
    [
      "images --all --quiet",
      "network ls --quiet",
      "pod ps --quiet --no-trunc",
      "ps --all --quiet --no-trunc",
      "volume ls --quiet",
    ].sort(),
  );
});

test("inspectPrivateEngine reports an uninspected reason that is bounded and redacted", async () => {
  using f = makeFixture();
  const long = `PASSWORD=topsecret ${"x".repeat(400)}`;
  f.setRespond((args) => {
    if (args[0] === "ps") throw new Error(long);
    return { stdout: "" };
  });
  const scope = await inspectPrivateEngine({ exec: f.exec, runtime: f.runtime, seams: f.seams });
  expect(scope.inspection.status).toBe("uninspected");
  if (scope.inspection.status !== "uninspected") throw new Error("expected uninspected");
  expect(scope.inspection.reason.length).toBeLessThanOrEqual(300);
  expect(scope.inspection.reason).not.toContain("topsecret");
});

test("inspectPrivateEngine makes zero in-VM calls for a stopped created machine", async () => {
  const calls: string[][] = [];
  const runtime: UninstallRuntime = {
    cmd: "/fixture/podman",
    providerId: "lando",
    managedSpawn: "connection",
    argsPrefix: ["--connection", "lando-root"],
    endpoint: "fixture-vm",
    machineState: "stopped",
  };
  const scope = await inspectPrivateEngine({
    exec: async (_file, args) => {
      calls.push([...args]);
      return { stdout: "" };
    },
    runtime,
  });
  expect(scope).toEqual({
    provider: "lando",
    placement: "created-machine",
    endpoint: "fixture-vm",
    inspection: {
      status: "uninspected",
      reason: "the managed machine is stopped; start it to count its resources",
    },
  });
  expect(calls).toEqual([]);
});

test.each([0, 200])(
  "resetLinuxRuntime uses the fixed six-spawn D2 sequence for %d containers",
  async (containerCount) => {
    using f = makeFixture();
    let psCalls = 0;
    f.setRespond((args) => {
      if (args[0] === "ps") {
        psCalls += 1;
        return { stdout: psCalls === 1 ? (containerCount === 0 ? "" : `${ids("c", containerCount)}\n`) : "" };
      }
      if (args[0] === "pod" && args[1] === "ps") return { stdout: "" };
      return { stdout: "" };
    });
    const result = await resetLinuxRuntime(f.exec, f.runtime, f.seams);
    expect(f.calls).toHaveLength(6);
    const pre = f.calls
      .slice(0, 2)
      .map((args) => args.join(" "))
      .sort();
    expect(pre).toEqual(["pod ps --quiet --no-trunc", "ps --all --quiet --no-trunc"].sort());
    expect(f.calls.slice(2, 4)).toEqual([
      ["pod", "rm", "--all", "--force", "--time", "0"],
      ["rm", "--all", "--force", "--time", "0"],
    ]);
    const verify = f.calls
      .slice(4, 6)
      .map((args) => args.join(" "))
      .sort();
    expect(verify).toEqual(["pod ps --quiet --no-trunc", "ps --all --quiet --no-trunc"].sort());
    expect(
      f.calls.some((args) => (args.includes("network") || args.includes("volume")) && args.includes("rm")),
    ).toBe(false);
    expect(f.calls.some((args) => args.includes("--volumes"))).toBe(false);
    expect(result.removed).toEqual(
      containerCount === 0
        ? []
        : Array.from({ length: containerCount }, (_, index) => `container c-${index + 1}`),
    );
  },
);

test("resetLinuxRuntime fails with a bounded message and complete failed list when resources remain", async () => {
  using f = makeFixture();
  const remaining = Array.from({ length: 7 }, (_, index) => `c-${index + 1}`);
  f.setRespond((args) => {
    if (args[0] === "ps") return { stdout: `${remaining.join("\n")}\n` };
    return { stdout: "" };
  });
  const failure = await resetLinuxRuntime(f.exec, f.runtime, f.seams).then(
    () => new Error("expected reset to fail"),
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
  if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
  expect(failure.failed).toEqual(remaining.map((id) => `container ${id}`));
  expect(failure.removed).toEqual([]);
  expect(failure.retained).toEqual([]);
  expect(failure.message).toStartWith("Could not empty Lando's managed runtime storage.");
  expect(failure.message).toContain(
    "Still present: container c-1; container c-2; container c-3; container c-4; container c-5; and 2 more.",
  );
  expect(failure.message).not.toContain("c-6");
  expect(failure.message.length).toBeLessThan(500);
  expect(failure.remediation).toContain("Lando kept the managed runtime and its state");
});

test("resetLinuxRuntime accepts nonzero removal exits when verification is empty", async () => {
  using f = makeFixture();
  let psCalls = 0;
  f.setRespond((args) => {
    if (args[0] === "pod" && args[1] === "rm") throw Object.assign(new Error("busy"), { code: 125 });
    if (args[0] === "rm") throw Object.assign(new Error("already gone"), { code: 125 });
    if (args[0] === "ps") {
      psCalls += 1;
      return { stdout: psCalls === 1 ? "container-id\n" : "" };
    }
    return { stdout: "" };
  });
  const result = await resetLinuxRuntime(f.exec, f.runtime, f.seams);
  expect(result.removed).toEqual(["container container-id"]);
  expect(f.calls).toHaveLength(6);
});

test("resetLinuxRuntime includes one bounded cause line when removal and verification fail", async () => {
  using f = makeFixture();
  let psCalls = 0;
  const longCause = `removal failed ${"z".repeat(400)}`;
  f.setRespond((args) => {
    if (args[0] === "pod" && args[1] === "rm") throw new Error(longCause);
    if (args[0] === "rm") throw new Error(longCause);
    if (args[0] === "ps") {
      psCalls += 1;
      return { stdout: psCalls === 1 ? "still-here\n" : "still-here\n" };
    }
    return { stdout: "" };
  });
  const failure = await resetLinuxRuntime(f.exec, f.runtime, f.seams).then(
    () => new Error("expected reset to fail"),
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(UninstallResourceCleanupError);
  if (!(failure instanceof UninstallResourceCleanupError)) throw failure;
  expect(failure.failed).toEqual(["container still-here"]);
  const causeLine = failure.message.split("Cause: ")[1] ?? "";
  expect(causeLine.length).toBeLessThanOrEqual(301);
  expect(failure.message).not.toContain("z".repeat(350));
});

test("resetLinuxRuntime fails closed and spawns nothing when storage becomes a symlink", async () => {
  using f = makeFixture();
  rmSync(join(f.runtimeDir, "storage"), { recursive: true, force: true });
  mkdirSync(join(f.root, "relocated"));
  symlinkSync(join(f.root, "relocated"), join(f.runtimeDir, "storage"));
  const failure = await resetLinuxRuntime(f.exec, f.runtime, f.seams).then(
    () => new Error("expected relocation refusal"),
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(UninstallRelocatedStorageError);
  expect(f.calls).toEqual([]);
});
