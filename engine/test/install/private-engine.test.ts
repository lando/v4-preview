import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { inspectPrivateEngine, resetLinuxRuntime } from "../../src/install/private-engine.ts";
import { UninstallRelocatedStorageError } from "../../src/install/relocated-storage-refusal.ts";
import { UninstallResourceCleanupError } from "../../src/install/uninstall-cleanup-error.ts";
import type { UninstallRuntime, UninstallRuntimeSeams } from "../../src/install/uninstall-runtime.ts";

const makeFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "lando-private-engine-"));
  const userDataRoot = join(root, "data");
  const runtimeDir = join(userDataRoot, "runtime");
  const storageDir = join(runtimeDir, "storage");
  mkdirSync(join(runtimeDir, "bin"), { recursive: true });
  mkdirSync(storageDir, { recursive: true });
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
    storageDir,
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

const startPodmanApi = (
  socketPath: string,
  responder: (path: string) => { readonly status?: number; readonly body: string },
): { readonly stop: () => void; readonly paths: string[] } => {
  const paths: string[] = [];
  const pending = new WeakMap<object, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, bytes) {
        const text = (pending.get(socket) ?? "") + new TextDecoder().decode(bytes);
        if (!text.includes("\r\n\r\n")) {
          pending.set(socket, text);
          return;
        }
        const path = text.split(" ")[1] ?? "/";
        paths.push(path);
        const reply = responder(path);
        const status = reply.status ?? 200;
        const head = `HTTP/1.1 ${status} ${status === 200 ? "OK" : "Error"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(reply.body)}\r\nConnection: close\r\n\r\n`;
        socket.write(head + reply.body);
        socket.end();
      },
    },
  });
  return { paths, stop: () => server.stop(true) };
};

const ids = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index + 1}`).join("\n");

test("inspectPrivateEngine counts all five resource kinds through the running API socket only", async () => {
  using f = makeFixture();
  mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
  const bodies: Record<string, readonly unknown[]> = {
    containers: Array.from({ length: 3 }, (_, index) => ({ Id: `c-${index + 1}` })),
    pods: Array.from({ length: 2 }, (_, index) => ({ Id: `p-${index + 1}` })),
    volumes: Array.from({ length: 4 }, (_, index) => ({ Name: `v-${index + 1}` })),
    networks: Array.from({ length: 5 }, (_, index) => ({ Name: `n-${index + 1}` })),
    images: Array.from({ length: 6 }, (_, index) => ({ Id: `i-${index + 1}` })),
  };
  const server = startPodmanApi(join(f.runtimeDir, "run", "podman.sock"), (path) => {
    if (path.includes("/_ping")) return { body: "OK" };
    if (path.includes("/containers/json")) return { body: JSON.stringify(bodies.containers) };
    if (path.includes("/pods/json")) return { body: JSON.stringify(bodies.pods) };
    if (path.includes("/volumes/json")) return { body: JSON.stringify(bodies.volumes) };
    if (path.includes("/networks/json")) return { body: JSON.stringify(bodies.networks) };
    if (path.includes("/images/json")) return { body: JSON.stringify(bodies.images) };
    return { status: 404, body: "{}" };
  });
  try {
    const scope = await inspectPrivateEngine({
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
    expect(f.calls).toEqual([]);
    expect(server.paths.filter((path) => path.includes("/_ping"))).toHaveLength(1);
    expect(
      server.paths
        .filter((path) => !path.includes("/_ping"))
        .map((path) => path.replace(/^.*\/libpod\//u, "").replace(/\?.*$/u, ""))
        .sort(),
    ).toEqual(["containers/json", "images/json", "networks/json", "pods/json", "volumes/json"].sort());
  } finally {
    server.stop();
  }
});

test("inspectPrivateEngine reports the service down as uninspected without direct spawns or prepare", async () => {
  using f = makeFixture();
  let prepared = 0;
  const scope = await inspectPrivateEngine({
    exec: f.exec,
    runtime: f.runtime,
    seams: {
      prepareRuntimeDir: () => {
        prepared += 1;
        return Effect.succeed(join(f.root, "private-xdg"));
      },
    },
  });
  expect(scope.inspection).toEqual({
    status: "uninspected",
    reason: "the managed runtime is not running, so its resources were not counted",
  });
  expect(f.calls).toEqual([]);
  expect(prepared).toBe(0);
});

test("inspectPrivateEngine treats a refused socket connection as not running", async () => {
  using f = makeFixture();
  mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
  writeFileSync(join(f.runtimeDir, "run", "podman.sock"), "");
  const scope = await inspectPrivateEngine({ exec: f.exec, runtime: f.runtime, seams: f.seams });
  expect(scope.inspection).toEqual({
    status: "uninspected",
    reason: "the managed runtime is not running, so its resources were not counted",
  });
  expect(f.calls).toEqual([]);
});

test("inspectPrivateEngine reports a ping HTTP error as an unanswered runtime", async () => {
  using f = makeFixture();
  mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
  const server = startPodmanApi(join(f.runtimeDir, "run", "podman.sock"), () => ({
    status: 503,
    body: "PASSWORD=topsecret",
  }));
  try {
    const scope = await inspectPrivateEngine({ exec: f.exec, runtime: f.runtime, seams: f.seams });
    expect(scope.inspection.status).toBe("uninspected");
    if (scope.inspection.status !== "uninspected") throw new Error("expected uninspected");
    expect(scope.inspection.reason).toContain("the managed runtime did not answer");
    expect(scope.inspection.reason).toContain("HTTP 503");
    expect(scope.inspection.reason).not.toContain("topsecret");
    expect(scope.inspection.reason.length).toBeLessThanOrEqual(300);
  } finally {
    server.stop();
  }
});

test("inspectPrivateEngine reports a ping timeout as an unanswered runtime", async () => {
  using f = makeFixture();
  mkdirSync(join(f.runtimeDir, "run"), { recursive: true });
  const server = Bun.listen({
    unix: join(f.runtimeDir, "run", "podman.sock"),
    socket: {
      data() {},
    },
  });
  try {
    const scope = await inspectPrivateEngine({ exec: f.exec, runtime: f.runtime, seams: f.seams });
    expect(scope.inspection.status).toBe("uninspected");
    if (scope.inspection.status !== "uninspected") throw new Error("expected uninspected");
    expect(scope.inspection.reason).toContain("the managed runtime did not answer");
    expect(scope.inspection.reason.length).toBeLessThanOrEqual(300);
  } finally {
    server.stop(true);
  }
}, 10_000);

test("inspectPrivateEngine reports an uninspected reason that is bounded and redacted", async () => {
  const runtime: UninstallRuntime = {
    cmd: "/fixture/podman",
    providerId: "lando",
    managedSpawn: "connection",
    endpoint: "fixture-vm",
    argsPrefix: [],
    machineState: "running",
  };
  const long = `PASSWORD=topsecret ${"x".repeat(400)}`;
  const scope = await inspectPrivateEngine({
    exec: async (_file, args) => {
      if (args.includes("ps")) throw new Error(long);
      return { stdout: "" };
    },
    runtime,
  });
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
    inspection: expect.objectContaining({ status: "uninspected" }),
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

test("resetLinuxRuntime rechecks placement before the second destructive exec and skips it after a flip", async () => {
  using f = makeFixture();
  f.setRespond((args) => {
    if (args[0] === "pod" && args[1] === "rm") {
      rmSync(f.storageDir, { recursive: true, force: true });
      const relocated = join(f.root, "relocated");
      mkdirSync(relocated, { recursive: true });
      symlinkSync(relocated, f.storageDir);
    }
    return { stdout: "" };
  });
  const failure = await resetLinuxRuntime(f.exec, f.runtime, f.seams).then(
    () => new Error("expected placement flip to refuse"),
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(UninstallRelocatedStorageError);
  expect(f.calls.map((args) => args.join(" ")).filter((call) => call.includes("rm"))).toEqual([
    "pod rm --all --force --time 0",
  ]);
  expect(f.calls.some((args) => args[0] === "rm" && !args.includes("pod"))).toBe(false);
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
