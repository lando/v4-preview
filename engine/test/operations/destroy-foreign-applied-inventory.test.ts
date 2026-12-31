import { expect, test } from "bun:test";
import { withRouteRetryFixture } from "./destroy-route-retry-fixture.ts";

const evidence = "foreign applied with connected inventory";

test.each(["user", "global"] as const)(
  "%s scoped destroy removes connected containers and follows its volume choice despite a foreign receipt",
  (kind) =>
    withRouteRetryFixture(
      { kind, evidence, connectedData: true },
      async ({ run, holdings, routing, original, replacement, native, serviceName }) => {
        const volumes = kind === "global";
        expect(await run({ volumes })).toMatchObject({ _tag: "Failure", failure: routing.failure });
        expect(await holdings()).toMatchObject({
          applied: original.fingerprint,
          engines: [original.fingerprint, replacement.fingerprint].sort(),
        });
        expect(native.holdings()).toEqual({ containerPresent: true, volumePresent: true });

        routing.repair();
        expect(await run({ volumes })).toMatchObject({
          _tag: "Success",
          success: { servicesDestroyed: [serviceName], dataVolumesRemoved: volumes },
        });
        expect(await holdings()).toMatchObject({
          applied: undefined,
          engines: volumes ? [] : [replacement.fingerprint],
        });
        expect(native.holdings()).toEqual({ containerPresent: false, volumePresent: !volumes });
        expect(routing.snapshot()).toEqual({ published: false, attempts: 2, reconciliations: 1 });
      },
    ),
);

test.each(["user", "global"] as const)(
  "%s scoped destroy keeps retry evidence on marker drift and connected removal failure",
  (kind) =>
    withRouteRetryFixture(
      { kind, evidence },
      async ({
        run,
        holdings,
        routing,
        original,
        replacement,
        native,
        serviceName,
        driftDuringWithdrawal,
      }) => {
        routing.repair();
        driftDuringWithdrawal(true);
        expect(await run()).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProviderUnavailableError", operation: "storage-identity" },
        });
        expect(await holdings()).toMatchObject({
          applied: original.fingerprint,
          engines: [original.fingerprint, replacement.fingerprint].sort(),
        });
        expect(native.holdings().containerPresent).toBe(true);

        driftDuringWithdrawal(false);
        native.refuse(true);
        expect(await run()).toMatchObject({ _tag: "Failure", failure: native.failure });
        expect(await holdings()).toMatchObject({ applied: undefined, engines: [replacement.fingerprint] });
        expect(native.holdings().containerPresent).toBe(true);

        native.refuse(false);
        expect(await run()).toMatchObject({ _tag: "Success", success: { servicesDestroyed: [serviceName] } });
        expect(await holdings()).toMatchObject({ applied: undefined, engines: [] });
        expect(native.holdings().containerPresent).toBe(false);
      },
    ),
);

test("global scoped purge refuses foreign-only inventory without changing routes or claims", () =>
  withRouteRetryFixture(
    { kind: "global", evidence: "foreign inventory" },
    async ({ run, holdings, routing, original, replacement }) => {
      routing.repair();
      const result = await run({ purge: true });
      expect({ result, holdings: await holdings(), routes: routing.snapshot() }).toMatchObject({
        result: {
          _tag: "Failure",
          failure: {
            _tag: "ProviderUnavailableError",
            operation: "resource-ownership",
            details: {
              reason: "foreign-engine",
              engine: original.fingerprint,
              currentEngine: replacement.fingerprint,
            },
          },
        },
        holdings: { engines: [original.fingerprint] },
        routes: { published: true, attempts: 0, reconciliations: 0 },
      });
    },
  ));

test("global scoped purge removes connected inventory and reports retained foreign claims", () =>
  withRouteRetryFixture(
    { kind: "global", evidence: "mixed inventory", connectedData: true },
    async ({ run, holdings, routing, original, native, serviceName }) => {
      routing.repair();
      const result = await run({ purge: true });
      expect({ result, holdings: await holdings(), native: native.holdings() }).toMatchObject({
        result: {
          _tag: "Success",
          success: {
            servicesDestroyed: [serviceName],
            dataVolumesRemoved: true,
            skipped: expect.arrayContaining([
              expect.objectContaining({ appId: "global", kind: "volume", resource: "data" }),
            ]),
          },
        },
        holdings: { engines: [original.fingerprint] },
        native: { containerPresent: false, volumePresent: false },
      });
      expect(routing.snapshot()).toEqual({ published: false, attempts: 1, reconciliations: 1 });
    },
  ));

test("global scoped purge refuses a foreign applied receipt even with connected inventory", () =>
  withRouteRetryFixture(
    { kind: "global", evidence },
    async ({ run, holdings, routing, original, replacement, native }) => {
      expect(await run({ purge: true })).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppPlacementError" },
      });
      expect(await holdings()).toMatchObject({
        applied: original.fingerprint,
        engines: [original.fingerprint, replacement.fingerprint].sort(),
      });
      expect(routing.snapshot().published).toBe(true);
      expect(native.holdings().containerPresent).toBe(true);
    },
  ));

test("global volumes refuses a foreign applied receipt without connected inventory", () =>
  withRouteRetryFixture(
    { kind: "global", evidence: "foreign applied" },
    async ({ run, holdings, routing, original }) => {
      expect(await run({ volumes: true })).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppPlacementError" },
      });
      expect(await holdings()).toMatchObject({ applied: original.fingerprint, engines: [] });
      expect(routing.snapshot().published).toBe(true);
    },
  ));

test.each(["user", "global"] as const)(
  "%s destroy does not treat a connected sibling as proof of ownership for the foreign receipt",
  (kind) =>
    withRouteRetryFixture(
      { kind, evidence: "foreign applied with connected sibling" },
      async ({ run, holdings, routing, replacement, native }) => {
        routing.repair();
        expect(await run()).toMatchObject({ _tag: "Success", success: { servicesDestroyed: [] } });
        expect(await holdings()).toMatchObject({ applied: undefined, engines: [replacement.fingerprint] });
        expect(native.holdings().containerPresent).toBe(true);
        expect(routing.snapshot().reconciliations).toBe(0);
      },
    ),
);
