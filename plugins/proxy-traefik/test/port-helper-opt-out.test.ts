import { expect, test } from "bun:test";
import { makeHostChangeApplier } from "@lando/engine/host-changes/apply";
import { decideHostChange } from "@lando/engine/host-changes/plan";
import { service as runner } from "@lando/engine/services/process-runner";
import type { LandoEvent } from "@lando/sdk/services";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { type SchemeProbe, defaultAcquisitionFingerprint } from "../src/port-acquisition.ts";
import { readAcquisitionState, writeAcquisitionState } from "../src/port-acquisition-record.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { POLKIT_RULE_PATH } from "../src/socket-proxy-install.ts";
import { launchctlFixture } from "./_support/launchctl-fixture.ts";
import { forwarderFixture } from "./loopback-forwarder-fixture.ts";
import { GONE, config, foreignUnits, harness, installedHelper, ok } from "./socket-proxy-plan-fixture.ts";

const disabled = { ...config, portHelper: false };
const select = (router: ReturnType<typeof makeTraefikRouterService>) =>
  Effect.runPromise(router.portSelection ?? Effect.succeed(undefined));

test.each([
  ["absent", {}],
  ["missing owner root", foreignUnits(GONE)],
  ["another existing owner", { ...foreignUnits("/lando/other"), "/lando/other": "directory" }],
  ["unstamped", foreignUnits(undefined)],
  ["mixed", { ...foreignUnits("/lando"), [POLKIT_RULE_PATH]: "not a Lando rule" }],
] as const)("opt-out plans no Linux install or takeover for %s artifacts", async (_kind, artifacts) => {
  const { router } = harness(artifacts);
  expect(await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]))).toEqual([]);
});

test("Linux prepare falls back without starting or warning about an installed inactive helper", async () => {
  const { router, starts, events } = harness(await installedHelper());

  await Effect.runPromise(router.prepare?.(disabled) ?? Effect.void);

  expect((await select(router))?.mode).toBe("fallback");
  expect(starts).toEqual([]);
  expect(events.filter(({ _tag }) => _tag === "message.warn")).toEqual([]);
});

const servingLinuxRouter = async (noHelperAnswers: boolean) => {
  const fixture = harness(await installedHelper());
  const { dependencies, paths } = fixture;
  const { globalApp, fileSystem } = dependencies;
  const preferred = (): SchemeProbe => ({
    bind: fixture.host.has(POLKIT_RULE_PATH)
      ? { kind: "EADDRINUSE", code: "EADDRINUSE" }
      : { kind: "EACCES", code: "EACCES" },
    forward: { kind: "failure" },
  });
  let running: readonly number[] = [38080, 38443];
  const published: (readonly number[])[] = [];
  const verified = new Set<number>();
  const router = makeTraefikRouterService({
    ...dependencies,
    socketProxy: {
      ...dependencies.socketProxy,
      classifyOverride: {
        get http() {
          return preferred();
        },
        get https() {
          return preferred();
        },
      },
    },
    probeForward: (_host, port) =>
      Effect.sync(() => {
        if (port === 80 || port === 443) {
          const hop = port === 80 ? 38080 : 38443;
          return { kind: running.includes(hop) ? "success" : "failure" };
        }
        if (!noHelperAnswers || !running.includes(port)) return { kind: "failure" };
        verified.add(port);
        return { kind: "success" };
      }),
    globalApp: {
      ...globalApp,
      observePublishPorts: (_service, requested) =>
        Effect.sync(() => {
          const current = requested.filter((port) => running.includes(port));
          return { owned: current, running: current };
        }),
      ensureRunning: Effect.fnUntraced(function* () {
        const state = yield* readAcquisitionState(fileSystem, paths);
        if (state === undefined) return yield* Effect.die("Expected a publication to be staged.");
        running = [state.bindHttpPort ?? state.httpPort, state.bindHttpsPort ?? state.httpsPort];
        published.push(running);
        return [];
      }),
    },
  });
  await Effect.runPromise(
    writeAcquisitionState(fileSystem, paths, {
      mode: "socket-helper",
      httpPort: 80,
      httpsPort: 443,
      bindHttpPort: 38080,
      bindHttpsPort: 38443,
      fingerprint: defaultAcquisitionFingerprint(),
      helperInstalled: true,
      socketsActive: true,
    }),
  );
  return { ...fixture, router, published, verified };
};

test("a declined Linux removal retains the verified pair without republishing or starting sockets", async () => {
  const { router, published, starts, events } = await servingLinuxRouter(true);
  const proposals = await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]));
  const { applier } = makeHostChangeApplier({ proposals, approved: new Set(), redact: String });

  await Effect.runPromise(
    Effect.scoped(
      router.setup(disabled, { intent: "configure", reacquirePorts: true, hostChanges: applier }),
    ),
  );

  expect((await select(router))?.mode).toBe("helper");
  expect(published).toEqual([]);
  expect(starts).toEqual([]);
  expect(events.filter(({ _tag }) => _tag === "message.warn")).toEqual([]);
});

test.each(["verified", "unanswered", "stale-owned", "stale-foreign"] as const)(
  "setup --yes removes the owned Linux helper only with verified fallback and unchanged ownership (%s)",
  async (scenario) => {
    const { router, host, starts, verified, events } = await servingLinuxRouter(scenario !== "unanswered");
    const proposals = await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]));
    expect(proposals.map(({ change }) => [String(change.id), change.requirement])).toEqual([
      ["proxy-traefik:remove-socket-helper", "recommended"],
    ]);
    const approved = new Set(
      proposals
        .map(({ change }) => change)
        .filter(
          (change) =>
            decideHostChange(change, { yes: true, canAsk: false, optInFlags: new Set() }) === "approved",
        )
        .map(({ id }) => id),
    );
    expect(approved.size).toBe(1);
    const verificationsAtRemoval: number[][] = [];
    const run = makeHostChangeApplier({
      proposals,
      approved,
      session: {
        transport: "direct",
        elevate: () =>
          Effect.sync(() => {
            verificationsAtRemoval.push([...verified].sort((a, b) => a - b));
            host.clear();
            return ok();
          }),
      },
      redact: String,
    });
    if (scenario === "stale-foreign") host.set(POLKIT_RULE_PATH, "changed by another installation");
    if (scenario === "stale-owned") host.set(POLKIT_RULE_PATH, `${host.get(POLKIT_RULE_PATH)}\n// edited`);

    await Effect.runPromise(
      Effect.gen(function* () {
        const setup = yield* Effect.forkChild(
          Effect.scoped(
            router.setup(disabled, { intent: "configure", reacquirePorts: true, hostChanges: run.applier }),
          ),
        );
        if (scenario === "unanswered") yield* TestClock.adjust(10_000);
        yield* Fiber.join(setup);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    const removed = scenario === "verified";
    expect(verificationsAtRemoval).toEqual(removed ? [[8080, 8443]] : []);
    expect(host.has(POLKIT_RULE_PATH)).toBe(!removed);
    expect(run.outcomes().map(({ outcome }) => outcome)).toEqual([
      removed ? "applied" : scenario === "unanswered" ? "skipped" : "stale",
    ]);
    const selection = await select(router);
    expect(selection?.mode).toBe(
      scenario === "unanswered" || scenario === "stale-owned" ? "helper" : "fallback",
    );
    if (removed) {
      expect(selection?.http.fallbackReason).toBe("permission-denied");
      expect(selection?.https.fallbackReason).toBe("permission-denied");
    }
    expect(starts).toEqual([]);
    expect(events.filter((event) => event._tag === "message.warn").map(({ code }) => code)).toEqual(
      removed
        ? []
        : [
            "LANDO_ROUTER_HELPER_CLEANUP_PENDING",
            ...(scenario === "stale-foreign" ? ["LANDO_ROUTER_PORT_OCCUPIED"] : []),
          ],
    );
  },
);

test.skipIf(process.platform === "win32")(
  "macOS opt-out does not plan an install or warn about a missing forwarder",
  async () => {
    await using temp = await launchctlFixture();
    const { dependencies, published } = forwarderFixture(temp.host, temp.root);
    const events: LandoEvent[] = [];
    const router = makeTraefikRouterService({
      ...dependencies,
      events: { publish: (event) => Effect.sync(() => void events.push(event)) },
    });

    expect(await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]))).toEqual([]);
    await Effect.runPromise(router.prepare?.(disabled) ?? Effect.void);

    expect(published).toEqual([[8080, 8443]]);
    expect(await temp.jobs()).toEqual([]);
    expect(events.filter(({ _tag }) => _tag === "message.warn")).toEqual([]);
  },
);

test.skipIf(process.platform === "win32")(
  "macOS keeps serving through the owned forwarder until setup approves and verifies a cutover",
  async () => {
    await using temp = await launchctlFixture();
    const { router, approve, published } = forwarderFixture(temp.host, temp.root, {
      probeForward: () => Effect.succeed({ kind: "success" }),
    });
    const install = await Effect.runPromise(approve);
    await Effect.runPromise(
      Effect.scoped(router.setup(config, { intent: "configure", hostChanges: install.applier })),
    );
    const serving = await temp.jobs();
    expect(serving).toHaveLength(2);
    const before = [...published];

    await Effect.runPromise(router.prepare?.(disabled) ?? Effect.void);

    expect(published).toEqual(before);
    expect(await temp.jobs()).toEqual(serving);
    expect((await select(router))?.mode).toBe("helper");

    const proposals = await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]));
    expect(proposals.map(({ change }) => [String(change.id), change.consent, change.requirement])).toEqual([
      ["proxy-traefik:remove-loopback-forwarder", "standard", "recommended"],
    ]);
    const removal = makeHostChangeApplier({
      proposals,
      approved: new Set(proposals.map(({ change }) => change.id)),
      runner,
      redact: String,
    });
    await Effect.runPromise(
      Effect.scoped(router.setup(disabled, { intent: "configure", hostChanges: removal.applier })),
    );
    expect(removal.outcomes().map(({ outcome }) => outcome)).toEqual(["applied"]);
    expect(published.slice(before.length)).toEqual([[8080, 8443]]);
    expect(await temp.jobs()).toEqual([]);
    expect((await select(router))?.mode).toBe("fallback");
  },
);
