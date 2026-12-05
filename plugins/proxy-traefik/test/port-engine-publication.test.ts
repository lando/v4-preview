import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { config, fixture, router } from "./port-acquisition-fixture.ts";

const lowPorts = { ...config, router: { ...router, httpPort: 781, httpsPort: 782 } };

test.each([true, false])(
  "prepare retries engine refusals on CLI-bindable ports (#3104; threshold: %s)",
  async (reportThreshold) => {
    const f = fixture("linux", { reportThreshold });
    f.refusePreferred();
    const prepare = f.service.prepare;
    if (prepare === undefined) throw new Error("Traefik requires prepare");

    await Effect.runPromise(prepare(lowPorts));

    expect(f.applied.map(({ httpPort, httpsPort }) => [httpPort, httpsPort])).toEqual([
      [781, 782],
      ...(reportThreshold ? [] : [[46081, 782]]),
      [46081, 46444],
    ]);
    expect(await Effect.runPromise(f.service.portSelection ?? Effect.succeed(undefined))).toMatchObject({
      mode: "fallback",
      http: { port: 46081, fallbackReason: "permission-denied", refusedBy: "engine" },
      https: { port: 46444, fallbackReason: "permission-denied", refusedBy: "engine" },
    });
  },
);

test("prepare propagates an unclassified failure when the host allowed the pair", async () => {
  const f = fixture("linux", { unclassifiedFailure: true });
  const prepare = f.service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");
  const result = await Effect.runPromise(Effect.result(prepare(lowPorts)));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProxySetupError", cause: expect.any(Error) },
  });
  expect(f.applied.map(({ httpPort, httpsPort }) => [httpPort, httpsPort])).toEqual([[781, 782]]);
});

test.each(["explicit rescan", "engine change"] as const)(
  "%s retries preferred ports after the refusal clears",
  async (rescan) => {
    const f = fixture();
    f.refusePreferred();
    const prepare = f.service.prepare;
    if (prepare === undefined) throw new Error("Traefik requires prepare");
    await Effect.runPromise(prepare(lowPorts));
    const selected = await f.state();
    if (selected === undefined) throw new Error("No fallback selected");
    f.seed(selected);
    // The preferred host probes now succeed, but a warm reuse must retain the engine diagnosis.
    await Effect.runPromise(prepare(lowPorts));
    expect((await f.state())?.refusedBy).toEqual({ http: "engine", https: "engine" });
    f.applied.length = 0;
    f.refusePreferred(false);
    if (rescan === "engine change") {
      f.changeEngine();
      await Effect.runPromise(prepare(lowPorts));
    } else {
      await Effect.runPromise(Effect.scoped(f.service.setup(lowPorts, { reacquirePorts: true })));
    }
    expect(f.applied.map(({ httpPort, httpsPort }) => [httpPort, httpsPort])).toEqual([[781, 782]]);
    expect((await f.state())?.mode).toBe("direct");
  },
);

test.each([
  { name: "a rootful engine reaches both ports", rootless: false, port: 781, reason: undefined },
  {
    name: "a rootless engine is not tried on host-denied ports",
    rootless: true,
    port: 46081,
    reason: "permission-denied",
  },
  {
    name: "the speculative start fails without a classified refusal",
    rootless: false,
    unclassifiedFailure: true,
    port: 46081,
    reason: "unknown",
  },
  {
    name: "the speculative pair does not accept TCP",
    rootless: false,
    unreachable: true,
    port: 46081,
    reason: "unknown",
  },
] as const)("selects the usable port when $name", async (row) => {
  const probing = Effect.runSync(Deferred.make<void>());
  const f = fixture("linux", {
    ...row,
    hostDeniesPreferred: true,
    onTcpProbe: Deferred.succeed(probing, undefined).pipe(Effect.asVoid),
  });
  const prepare = f.service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");

  await Effect.runPromise(
    "unreachable" in row
      ? Effect.gen(function* () {
          const attempt = yield* Effect.forkChild(prepare(lowPorts));
          yield* Deferred.await(probing);
          yield* TestClock.adjust(10_000);
          yield* Fiber.join(attempt);
        }).pipe(Effect.provide(TestClock.layer()))
      : prepare(lowPorts),
  );

  const selection = await Effect.runPromise(f.service.portSelection ?? Effect.succeed(undefined));
  expect(selection?.http.port).toBe(row.port);
  expect(selection?.http.fallbackReason).toBe(row.reason);
  expect(f.applied.map(({ httpPort }) => httpPort)).toEqual(
    row.rootless ? [46081] : row.port === 781 ? [781] : [781, 46081],
  );
});

test("prepare fails closed when the engine refuses a preferred-only pair", async () => {
  const f = fixture();
  f.refusePreferred();
  const prepare = f.service.prepare;
  if (prepare === undefined) throw new Error("Traefik requires prepare");
  const result = await Effect.runPromise(
    Effect.result(
      prepare({
        ...lowPorts,
        router: { ...lowPorts.router, httpFallbacks: [], httpsFallbacks: [] },
      }),
    ),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "RouterPortsExhausted", exhausted: "both" },
  });
});
