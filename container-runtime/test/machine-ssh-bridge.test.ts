import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath, type AgentSocketBridgeInput, AppId, PortNumber } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import {
  type MachineSshBridgeHost,
  findSshClient,
  makeMachineSshBridge,
} from "../src/podman/machine-ssh-bridge.ts";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const fixture = async (
  sshBinary: "ssh" | "ssh.exe" = "ssh",
  readyError?: Error,
  cleanupFails = false,
  exitControl?: { resolve: (code: number) => void; promise: Promise<number> },
) => {
  const stateDir = await mkdtemp(join(tmpdir(), "lando-agent-bridge-"));
  directories.push(stateDir);
  const calls: Array<{ readonly command: string; readonly args: readonly string[] }> = [];
  const events: string[] = [];
  const host: MachineSshBridgeHost = {
    which: (name) => name,
    run: async (command, args) => {
      calls.push({ command, args });
      events.push(args.at(-1) ?? "");
      return {
        exitCode: cleanupFails && (args.at(-1) ?? "").includes("rmdir --") ? 1 : 0,
        stderr: "",
        stdout:
          command === "podman"
            ? JSON.stringify([
                {
                  Name: "test-machine",
                  State: "running",
                  Created: "2026-09-22",
                  SSHConfig: { IdentityPath: "/identity", Port: 63397, RemoteUsername: "user" },
                },
              ])
            : args.at(-1) === 'printf %s "$HOME"'
              ? "/home/user"
              : "",
      };
    },
    start: (command, args) => {
      calls.push({ command, args });
      events.push("start");
      return {
        exited: exitControl?.promise ?? Promise.resolve(0),
        waitReady: async () => {
          if (readyError !== undefined) throw readyError;
          events.push("ready");
        },
        close: async () => {
          events.push("close");
        },
      };
    },
  };
  return {
    calls,
    events,
    stateDir,
    bridge: makeMachineSshBridge({
      podmanBin: "podman",
      machineName: "test-machine",
      stateDir,
      sshBinary,
      providerId: "podman",
      host,
    }),
  };
};

const input = {
  appId: AppId.make("my-app"),
  appRoot: AbsolutePath.make("/apps/my-app"),
  sessionId: "first",
  kind: "ssh",
  socketName: "agent.sock",
  upstream: { _tag: "unix", path: "/tmp/host agent.sock" },
} satisfies AgentSocketBridgeInput;
const directory = (session: string) =>
  `/home/user/.local/share/lando/agent-socket/${createHash("sha256").update(`my-app/${session}`).digest("hex").slice(0, 32)}`;

test.skipIf(process.platform === "win32")(
  "agent socket bridge keeps its known-hosts folder private",
  async () => {
    const f = await fixture();
    const umask = process.umask(0o002);
    try {
      await Effect.runPromise(Effect.scoped(f.bridge.openAgentSocketBridge(input)));
    } finally {
      process.umask(umask);
    }
    expect((await stat(join(f.stateDir, "host-proxy"))).mode & 0o777).toBe(0o700);
  },
);

test("agent socket bridge reverse-forwards a unix upstream into a session-unique guest directory", async () => {
  // Given: a machine with a host Unix agent and two independent sessions.
  const f = await fixture();
  // When: both session bridges are opened.
  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.all([
        f.bridge.openAgentSocketBridge(input),
        f.bridge.openAgentSocketBridge({ ...input, sessionId: "second" }),
      ]),
    ),
  );
  // Then: each mount and reverse forward names its own hashed guest directory.
  expect(results).toEqual([
    { _tag: "bind-directory", directory: AbsolutePath.make(directory("first")) },
    { _tag: "bind-directory", directory: AbsolutePath.make(directory("second")) },
  ]);
  const forwards = f.calls.filter((call) => call.args.includes("-R"));
  expect(forwards.map((call) => call.args[call.args.indexOf("-R") + 1])).toEqual([
    `${directory("first")}/agent.sock:/tmp/host agent.sock`,
    `${directory("second")}/agent.sock:/tmp/host agent.sock`,
  ]);
  expect(forwards[0]?.args).toContain("/dev/null");
  expect(f.events.findIndex((event) => event.includes("rm -f --"))).toBeLessThan(f.events.indexOf("start"));
  expect(f.events.findIndex((event) => event.includes("chmod 666"))).toBeGreaterThan(
    f.events.indexOf("ready"),
  );
  expect(f.events.some((event) => event.includes("mkdir -m 711 --"))).toBe(true);
  expect(
    f.events.some((event) => event.includes("chmod 711 -- /home/user/.local/share/lando/agent-socket")),
  ).toBe(true);
});

test("agent socket bridge reverse-forwards a loopback tcp upstream on windows", async () => {
  // Given: a Windows host broker listening on loopback.
  const f = await fixture("ssh.exe");
  // When: the agent bridge opens.
  await Effect.runPromise(
    Effect.scoped(
      f.bridge.openAgentSocketBridge({
        ...input,
        upstream: { _tag: "loopback-tcp", port: PortNumber.make(49160) },
      }),
    ),
  );
  // Then: Windows OpenSSH forwards the guest socket to that port.
  const forward = f.calls.find((call) => call.args.includes("-R"));
  expect(forward?.command).toBe("ssh.exe");
  expect(forward?.args).toContain("NUL");
  expect(forward?.args).toContain(`${directory("first")}/agent.sock:127.0.0.1:49160`);
});

test("scope close removes the guest socket and directory", async () => {
  // Given: a machine bridge scoped to this operation.
  const f = await fixture();
  // When: its scope closes.
  await Effect.runPromise(Effect.scoped(f.bridge.openAgentSocketBridge(input)));
  // Then: SSH closes before guest cleanup removes only that session's paths.
  expect(f.events.filter((event) => event === "close")).toHaveLength(1);
  expect(f.events.at(-1)).toBe(`rm -f -- ${directory("first")}/agent.sock; rmdir -- ${directory("first")}`);
  expect(f.events.at(-2)).toBe("close");
});

test("readiness failure closes SSH and reports the selected provider", async () => {
  // Given: SSH rejects the forward.
  const f = await fixture("ssh", new Error("forward rejected"));
  // When: the bridge is acquired.
  const result = await Effect.runPromise(Effect.result(Effect.scoped(f.bridge.openAgentSocketBridge(input))));
  // Then: the provider failure is actionable and partial resources are released.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure.providerId).toBe("podman");
    expect(result.failure.operation).toBe("agent-socket-bridge");
    expect(result.failure.remediation).toContain("lando setup --provider=podman");
  }
  expect(f.events).toContain("close");
  expect(f.events.at(-1)).toContain("rmdir --");
});

test("a failed cleanup does not hide why the reverse forward failed", async () => {
  // Given: SSH rejects the forward and the guest cleanup also fails.
  const readyError = new Error("forward rejected");
  const f = await fixture("ssh", readyError, true);
  // When: the bridge is acquired.
  const result = await Effect.runPromise(Effect.result(Effect.scoped(f.bridge.openAgentSocketBridge(input))));
  // Then: the reported failure still carries the original readiness error first.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    const cause = result.failure.cause;
    expect(cause).toBeInstanceOf(AggregateError);
    if (cause instanceof AggregateError) expect(cause.errors[0]).toBe(readyError);
  }
});

test("host-proxy bridge threads child.exited for liveness observation", async () => {
  // Given: a fake reverse-forward child whose exit is under test control.
  const pending = Promise.withResolvers<number>();
  const f = await fixture("ssh", undefined, false, pending);
  // When: the host-proxy bridge opens inside a retained scope.
  const handle = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* f.bridge.openHostProxyBridge({
          appId: AppId.make("my-app"),
          sessionId: "bridge-live",
          loopbackUrl: "http://127.0.0.1:49160",
        });
        // Then: callers receive the real exit promise, not a synthetic ready handle.
        expect(opened.socketPath).toContain("/host-proxy/");
        const raced = yield* Effect.promise(() =>
          Promise.race([
            opened.exited.then((code) => ({ _tag: "exited" as const, code })),
            Promise.resolve({ _tag: "pending" as const }),
          ]),
        );
        expect(raced).toEqual({ _tag: "pending" });
        pending.resolve(42);
        expect(yield* Effect.promise(() => opened.exited)).toBe(42);
        return opened.socketPath;
      }),
    ),
  );
  expect(handle).toContain("host-proxy.sock");
  expect(f.events).toContain("close");
});

test("prefers the SSH client Windows ships over the one Git Bash puts first on PATH", async () => {
  // Given a Windows directory and a PATH that both offer ssh.exe
  const root = await mkdtemp(join(tmpdir(), "lando-ssh-client-"));
  directories.push(root);
  const windows = join(root, "Windows", "System32", "OpenSSH");
  const git = join(root, "Git", "usr", "bin");
  for (const dir of [windows, git]) await mkdir(dir, { recursive: true });
  await writeFile(join(git, "ssh.exe"), "", { mode: 0o755 });
  const env = { SystemRoot: join(root, "Windows"), PATH: git };

  // Then PATH is used only until the Windows client is installed
  expect(findSshClient("ssh.exe", env)).toBe(join(git, "ssh.exe"));
  await writeFile(join(windows, "ssh.exe"), "", { mode: 0o755 });
  expect(findSshClient("ssh.exe", env)).toBe(join(windows, "ssh.exe"));
});
