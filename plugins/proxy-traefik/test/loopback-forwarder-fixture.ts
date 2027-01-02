import { hostChangeStepRunner, makeHostChangeApplier } from "@lando/engine/host-changes/apply";
import { service as runner } from "@lando/engine/services/process-runner";
import type { ProxyConfig } from "@lando/sdk/schema";
import type { GlobalPublishEngine } from "@lando/sdk/services";
import { Effect } from "effect";
import type { ForwarderHost } from "../src/loopback-forwarder-host.ts";
import { makeLoopbackForwarderHostMaintainer } from "../src/loopback-forwarder-host-maintainer.ts";
import { readAcquisitionState } from "../src/port-acquisition-record.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { TraefikProxyDependencies } from "../src/proxy-types.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

export const forwarderFixture = (
  host: ForwarderHost,
  root: string,
  options: Pick<TraefikProxyDependencies, "probeBind" | "probeForward" | "probeTcpOpen"> & {
    readonly config?: ProxyConfig;
    readonly engine?: GlobalPublishEngine;
    readonly onPublish?: (ports: readonly [number, number]) => Effect.Effect<void, unknown>;
  } = {},
) => {
  const fixture = makeHarness();
  const config = options.config ?? { defaultDomain: "lndo.site" };
  const paths = { platform: "darwin" as const, globalAppRoot: `${root}/global`, userDataRoot: root };
  const { probeForward: _, ...base } = fixture.dependencies;
  const published: Array<readonly [number, number]> = [];
  const advertised: Array<readonly [number, number]> = [];
  const { engine } = options;
  let running: readonly [number, number] | undefined;
  const dependencies: TraefikProxyDependencies = {
    ...base,
    paths,
    loopbackForwarder: host,
    probeBind:
      options.probeBind ??
      ((address, port) =>
        Effect.succeed(
          address === "127.0.0.1" && (port === 80 || port === 443)
            ? { kind: "EACCES", code: "EACCES" }
            : { kind: "success" },
        )),
    ...(options.probeForward === undefined ? {} : { probeForward: options.probeForward }),
    ...(options.probeTcpOpen === undefined ? {} : { probeTcpOpen: options.probeTcpOpen }),
    globalApp: {
      ...(engine === undefined ? {} : { publishEngine: () => Effect.succeed(engine) }),
      observePublishPorts: (_service, ports) =>
        Effect.sync(() => {
          const published = ports.filter((port) => running?.includes(port) === true);
          return { owned: published, running: published };
        }),
      ownedPublishPorts: (_service, ports) =>
        Effect.sync(() => ports.filter((port) => running?.includes(port) === true)),
      ensureRunning: Effect.fnUntraced(function* () {
        const state = yield* readAcquisitionState(base.fileSystem, paths);
        if (state === undefined) return yield* Effect.die("Expected staged port publication.");
        const pair = [state.bindHttpPort ?? state.httpPort, state.bindHttpsPort ?? state.httpsPort] as const;
        published.push(pair);
        advertised.push([state.httpPort, state.httpsPort]);
        yield* options.onPublish?.(pair) ?? Effect.void;
        running = pair;
        return [];
      }),
    },
  };
  const router = makeTraefikRouterService(dependencies);
  const plan = router.planHostChanges?.(config) ?? Effect.succeed([]);
  const approve = Effect.map(plan, (proposals) =>
    makeHostChangeApplier({
      proposals,
      approved: new Set(proposals.map(({ change }) => change.id)),
      runner,
      redact: (text) => text,
    }),
  );
  const maintainer = makeLoopbackForwarderHostMaintainer(() => host);
  const uninstallInput = {
    platform: "darwin" as const,
    userDataRoot: root,
    receipts: [],
    stateStore: makeAckStore([]),
  };
  const uninstall = Effect.gen(function* () {
    const [step] = yield* maintainer.uninstall.plan(uninstallInput);
    if (step?.change === undefined) return { outcome: step?.status };
    return yield* maintainer.uninstall.execute({
      ...uninstallInput,
      step,
      run: hostChangeStepRunner(step.change, { runner, redact: (text) => text }),
    });
  });
  return { router, approve, config, plan, uninstall, published, advertised, dependencies };
};
