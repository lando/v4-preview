import { ProviderId } from "@lando/sdk/schema";
import type { LandoEvent, ProcessResult } from "@lando/sdk/services";
import { makeTestCertificateAuthority } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { PublishEngine, SocketProxyDependencies, TraefikProxyDependencies } from "../src/proxy-types.ts";
import { socketProxyPolkitHeader, socketProxyUnitHeader } from "../src/socket-proxy-helper.ts";
import { POLKIT_RULE_PATH, PROXYD_CANDIDATES, SOCKET_UNIT_PATHS } from "../src/socket-proxy-install.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";

const ROOT = "/lando";
export const GONE = "/lando/gone";
export const ok = (): ProcessResult => ({ exitCode: 0, stdout: "", stderr: "" });
export const config = { defaultDomain: "lndo.site" };

export const foreignUnits = (owner: string | undefined): Record<string, string> => ({
  ...Object.fromEntries(
    SOCKET_UNIT_PATHS.map((path) => [
      path,
      owner === undefined ? "# lando-proxy-socket-helper\n" : `${socketProxyUnitHeader(owner)}\n`,
    ]),
  ),
  ...(owner === undefined ? {} : { [POLKIT_RULE_PATH]: socketProxyPolkitHeader(owner) }),
});

/** A Linux router whose ports 80 and 443 need privilege, with host files the helper may own. */
export const harness = (
  hostFiles: Readonly<Record<string, string>> = {},
  unprivilegedStart: ProcessResult = ok(),
  failedProbe?: "http" | "https",
) => {
  const elevations: string[] = [];
  const starts: string[] = [];
  const events: LandoEvent[] = [];
  const host = new Map(Object.entries(hostFiles));
  const files = new Map<string, string>();
  const paths = { platform: "linux", globalAppRoot: "/lando/global" } as const;
  let publishEngine: PublishEngine = { providerId: ProviderId.make("podman"), rootless: true };
  const elevate = (command: ReadonlyArray<string>) =>
    Effect.sync(() => {
      elevations.push(command.join(" "));
      return ok();
    });
  const socketProxy = {
    user: "lando-dev",
    userDataRoot: ROOT,
    hasHostSystemd: () => true,
    exists: (path) =>
      Effect.succeed(host.has(path) || PROXYD_CANDIDATES.some((candidate) => candidate === path)),
    readText: (path) =>
      host.has(path) ? Effect.succeed(host.get(path) ?? "") : Effect.fail(new Error(path)),
    processRunner: {
      run: (input) =>
        Effect.sync(() => {
          const script = input.args?.join(" ") ?? "";
          if (!script.includes("systemctl start")) return ok();
          starts.push(script);
          return unprivilegedStart;
        }),
      stream: () => Stream.empty,
      streamWithExit: () => Stream.empty,
    },
    classifyOverride: {
      http: { bind: { kind: "EACCES", code: "EACCES" }, forward: { kind: "failure" } },
      https: { bind: { kind: "EACCES", code: "EACCES" }, forward: { kind: "failure" } },
    },
    probeForward: (_host, _port, role) =>
      Effect.succeed({ kind: role === failedProbe ? "failure" : "success" }),
  } satisfies SocketProxyDependencies;
  const dependencies = {
    stateStore: makeAckStore([]),
    events: { publish: (event) => Effect.sync(() => void events.push(event)) },
    probeForward: () => Effect.succeed({ kind: "success" }),
    certificateAuthority: makeTestCertificateAuthority(),
    fileSystem: {
      mkdir: () => Effect.void,
      exists: (path) => Effect.succeed(files.has(path)),
      readText: (path) => Effect.succeed(files.get(path) ?? ""),
      readDir: () => Effect.succeed([]),
      writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      remove: (path) => Effect.sync(() => void files.delete(path)),
    },
    paths,
    globalApp: {
      ensureRunning: () => Effect.succeed([]),
      publishEngine: () => Effect.sync(() => publishEngine),
    },
    socketProxy,
  } satisfies TraefikProxyDependencies;
  const router = makeTraefikRouterService(dependencies);
  const plan = () => Effect.runPromise(router.planHostChanges?.(config) ?? Effect.succeed([]));
  const setup = (options: Parameters<typeof router.setup>[1]) =>
    Effect.runPromiseExit(Effect.scoped(router.setup(config, options)));
  return {
    router,
    elevations,
    starts,
    files,
    host,
    elevate,
    plan,
    setup,
    events,
    paths,
    dependencies,
    useEngine: (engine: PublishEngine) => {
      publishEngine = engine;
    },
  };
};

/** Host files as the planned install script would leave them: this data root's helper. */
export const installedHelper = async (): Promise<Record<string, string>> => {
  const [planned] = await harness().plan();
  const script = planned?.change.steps[0]?.argv[2] ?? "";
  return Object.fromEntries(
    [...script.matchAll(/cat > (\S+) <<'LANDO_PROXY_EOF'\n([\s\S]*?)LANDO_PROXY_EOF/gu)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ]),
  );
};
