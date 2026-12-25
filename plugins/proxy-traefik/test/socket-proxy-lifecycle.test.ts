import { describe, expect, test } from "bun:test";
import type { ProcessResult, ProcessRunner, ProcessSpawnOptions } from "@lando/sdk/services";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { type Context, Effect } from "effect";
import { defaultAcquisitionFingerprint } from "../src/port-acquisition.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import type { SocketProxyDependencies } from "../src/proxy-types.ts";
import {
  SOCKET_PROXY_POLKIT_PATH,
  SOCKET_PROXY_UNIT_PATHS,
  socketProxyPolkitHeader,
  socketProxyUnitHeader,
} from "../src/socket-proxy-helper.ts";
import { socketProxyControlCommands } from "./_support/socket-proxy-commands.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const ok = (stdout = ""): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });

type RunCall = {
  readonly cmd: string;
  readonly args: ReadonlyArray<string>;
};

const makeRunner = (
  handler: (input: ProcessSpawnOptions) => ProcessResult = () => ok(),
): {
  readonly service: Context.Service.Shape<typeof ProcessRunner>;
  readonly calls: () => ReadonlyArray<RunCall>;
} => {
  const calls: RunCall[] = [];
  return {
    service: {
      run: (input) =>
        Effect.sync(() => {
          calls.push({ cmd: input.cmd, args: [...input.args] });
          return handler(input);
        }),
      stream: () => {
        throw new Error("stream is unused");
      },
      streamWithExit: () => {
        throw new Error("streamWithExit is unused");
      },
    },
    calls: () => [...calls],
  };
};

const makeLifecycleHarness = (input: {
  readonly mode: "socket-helper" | "fallback";
  readonly helperInstalled: boolean;
  readonly helperOwner?: string;
}) => {
  const files = new Map<string, string>();
  const runner = makeRunner();
  const paths = { platform: "linux" as const, globalAppRoot: "/lando/global" };
  if (input.helperInstalled) {
    const owner = input.helperOwner ?? "/lando";
    for (const path of SOCKET_PROXY_UNIT_PATHS) files.set(path, socketProxyUnitHeader(owner));
    files.set(SOCKET_PROXY_POLKIT_PATH, socketProxyPolkitHeader(owner));
  }
  files.set(
    acquisitionStateFile(paths),
    `${JSON.stringify({
      mode: input.mode,
      httpPort: input.mode === "socket-helper" ? 80 : 8080,
      httpsPort: input.mode === "socket-helper" ? 443 : 8443,
      notices: [],
      fingerprint: defaultAcquisitionFingerprint(),
      ...(input.mode === "fallback" ? { fallbackReasons: { http: "occupied", https: "occupied" } } : {}),
      helperInstalled: input.helperInstalled,
      socketsActive: input.mode === "socket-helper",
      ...(input.mode === "socket-helper" ? { bindHttpPort: 38080, bindHttpsPort: 38443 } : {}),
    })}\n`,
  );
  const socketProxy: SocketProxyDependencies = {
    user: "lando-dev",
    userDataRoot: "/lando",
    hasHostSystemd: () => true,
    exists: (path) => Effect.succeed(files.has(path)),
    readText: (path) =>
      files.has(path) ? Effect.succeed(files.get(path) ?? "") : Effect.fail(new Error(path)),
    processRunner: runner.service,
    probeForward: () => Effect.succeed({ kind: "success" }),
  };
  const service = makeTraefikRouterService({
    stateStore: makeAckStore([]),
    readTraefikState: () => Effect.succeed("stopped"),
    probeForward: () => Effect.succeed({ kind: "success" }),
    certificateAuthority: makeTestCertificateAuthority(),
    fileSystem: {
      mkdir: () => Effect.void,
      writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      remove: (path) => Effect.sync(() => void files.delete(path)),
      exists: (path) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path) =>
        Effect.succeed(
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path) =>
        files.has(path) ? Effect.succeed(files.get(path) ?? "") : Effect.fail(new Error(path)),
    },
    paths,
    globalApp: {
      ensureRunning: () => Effect.succeed([{ name: "traefik", state: "running", endpoints: [] }]),
    },
    socketProxy,
  });
  return { service, runner, files, paths };
};

const stopInvocations = (runner: ReturnType<typeof makeRunner>) =>
  runner
    .calls()
    .flatMap((call) => socketProxyControlCommands([call.cmd, ...call.args]))
    .filter((command) => command[0] === "stop");

describe("socket proxy lifecycle stop", () => {
  test("stop clears installed helper sockets and acquisition after Traefik has stopped", async () => {
    // Given: persisted acquisition is socket-helper with units installed.
    const harness = makeLifecycleHarness({ mode: "socket-helper", helperInstalled: true });

    // When: the global proxy stops.
    await Effect.runPromise(harness.service.stop);

    // Then: systemctl stop is issued for the helper sockets and acquisition state is cleared.
    expect(stopInvocations(harness.runner)).toHaveLength(1);
    expect(harness.files.has(acquisitionStateFile(harness.paths))).toBe(false);
  });

  test("stop leaves sockets running when acquisition is not socket-helper", async () => {
    // Given: persisted acquisition is fallback even if units exist.
    const harness = makeLifecycleHarness({ mode: "fallback", helperInstalled: true });

    // When: the global proxy stops.
    await Effect.runPromise(harness.service.stop);

    // Then: no socket stop is issued.
    expect(stopInvocations(harness.runner)).toEqual([]);
  });

  test("stop never controls a helper now owned by another data root", async () => {
    const harness = makeLifecycleHarness({
      mode: "socket-helper",
      helperInstalled: true,
      helperOwner: "/other",
    });
    await Effect.runPromise(harness.service.stop);
    expect(harness.runner.calls()).toEqual([]);
  });
});
