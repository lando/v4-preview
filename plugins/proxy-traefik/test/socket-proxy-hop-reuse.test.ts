import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readAcquisitionState } from "../src/port-acquisition-record.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import { activeHelper } from "./port-acquisition-record-fixture.ts";
import { config, harness, installedHelper } from "./socket-proxy-plan-fixture.ts";

test.each([
  { observation: "running", reuses: true },
  { observation: "stopped", reuses: true },
  { observation: "ownership only", reuses: true },
  { observation: "one hop not owned", reuses: false },
  { observation: "foreign public listener", reuses: false },
] as const)(
  "keeps the recorded helper hops only with complete ownership and no competing listener ($observation)",
  async ({ observation, reuses }) => {
    const { dependencies, files, paths } = harness(await installedHelper(), {
      exitCode: 4,
      stdout: "",
      stderr: "Access denied",
    });
    const acquisition = acquisitionStateFile(paths);
    const recorded = `${JSON.stringify(activeHelper)}\n`;
    files.set(acquisition, recorded);
    const { bindHttpPort, bindHttpsPort } = activeHelper;
    const owned = (ports: readonly number[]) =>
      ports.filter(
        (port) => port === bindHttpPort || (port === bindHttpsPort && observation !== "one hop not owned"),
      );
    const { socketProxy } = dependencies;
    const starts: (readonly [number | undefined, number | undefined])[] = [];
    const router = makeTraefikRouterService({
      ...dependencies,
      socketProxy: {
        ...socketProxy,
        classifyOverride: {
          ...socketProxy.classifyOverride,
          http:
            observation === "foreign public listener"
              ? { bind: { kind: "EADDRINUSE", code: "EADDRINUSE" }, forward: { kind: "failure" } }
              : socketProxy.classifyOverride.http,
        },
      },
      globalApp: {
        ownedPublishPorts: (_service, ports) => Effect.succeed(owned(ports)),
        ...(observation === "ownership only"
          ? {}
          : {
              observePublishPorts: (_service, ports) =>
                Effect.succeed({
                  owned: owned(ports),
                  running: observation === "stopped" ? [] : owned(ports),
                }),
            }),
        ensureRunning: Effect.fnUntraced(function* () {
          const staged = yield* readAcquisitionState(dependencies.fileSystem, paths);
          starts.push([staged?.bindHttpPort, staged?.bindHttpsPort]);
          return [];
        }),
      },
    });
    if (router.prepare === undefined) throw new Error("Traefik requires prepare");

    await Effect.runPromise(router.prepare(config));

    const selection = await Effect.runPromise(router.portSelection ?? Effect.succeed(undefined));
    if (!reuses) {
      expect(selection).toMatchObject({ mode: "fallback", http: { port: 8080 }, https: { port: 8443 } });
      return;
    }
    expect(selection).toMatchObject({
      mode: "helper",
      http: { port: 80 },
      https: { port: 443 },
    });
    expect(files.get(acquisition)).toBe(recorded);
    expect(starts).toEqual(observation === "running" ? [] : [[bindHttpPort, bindHttpsPort]]);
  },
);
