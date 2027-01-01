import { expect, test } from "bun:test";
import { withRouteRetryFixture } from "./destroy-route-retry-fixture.ts";

test.each(["global", "user"] as const)(
  "%s scoped purge can retry route withdrawal without forgetting foreign inventory",
  (kind) =>
    withRouteRetryFixture(
      { kind, evidence: "mixed inventory", connectedData: true },
      async ({ run, holdings, routing, original, replacement, native, serviceName }) => {
        const options = { purge: true, volumes: true };
        expect(await run(options)).toMatchObject({ _tag: "Failure", failure: routing.failure });
        const afterFailure = await holdings();
        const nativeAfterFailure = native.holdings();
        const routesAfterFailure = routing.snapshot();

        routing.repair();
        const retry = await run(options);

        expect(retry).toMatchObject({
          _tag: "Success",
          success: {
            servicesDestroyed: [serviceName],
            dataVolumesRemoved: true,
            skipped: expect.arrayContaining([
              expect.objectContaining({
                appId: kind === "global" ? "global" : "app",
                kind: "volume",
                resource: "data",
              }),
            ]),
          },
        });
        expect(afterFailure.engines).toEqual([original.fingerprint, replacement.fingerprint].sort());
        expect(nativeAfterFailure).toEqual({ containerPresent: true, volumePresent: true });
        expect(routesAfterFailure).toEqual({ published: true, attempts: 1, reconciliations: 0 });
        expect((await holdings()).engines).toEqual([original.fingerprint]);
        expect(native.holdings()).toEqual({ containerPresent: false, volumePresent: false });
        expect(routing.snapshot()).toEqual({ published: false, attempts: 2, reconciliations: 1 });
      },
    ),
);
