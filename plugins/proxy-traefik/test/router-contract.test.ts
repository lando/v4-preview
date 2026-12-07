import { expect, test } from "bun:test";
import { runRouterServiceContractSuite } from "@lando/sdk/test";
import { Effect } from "effect";
import { deferredRouter } from "../src/deferred-router.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

test("satisfies the SDK router contract including read-only observation", async () => {
  const { service } = makeHarness();
  const result = await Effect.runPromise(
    runRouterServiceContractSuite({
      service,
      readRoutes: service.readAppliedRoutes,
    }),
  );
  expect(result).toBeUndefined();
});

test("reads the recorded public ports and fallback reasons through the deferred router without probing", async () => {
  const { dependencies, files } = makeHarness();
  const service = makeTraefikRouterService({
    ...dependencies,
    probeBind: () => Effect.die(new Error("port selection must not probe")),
  });
  const router = await Effect.runPromise(deferredRouter(service, Effect.succeed(service)));
  const selection = router.portSelection;
  if (selection === undefined) throw new Error("Traefik must report its port selection");
  expect(await Effect.runPromise(selection)).toBeUndefined();

  const path = acquisitionStateFile(dependencies.paths);
  const fingerprint = { http: [80, 8080], https: [443, 8443], bindAddress: "127.0.0.1" };
  files.set(
    path,
    JSON.stringify({
      mode: "fallback",
      httpPort: 8080,
      httpsPort: 443,
      fallbackReasons: { http: "permission-denied" },
      fingerprint,
    }),
  );
  expect(await Effect.runPromise(selection)).toEqual({
    mode: "fallback",
    bindAddress: "127.0.0.1",
    http: { port: 8080, preferredPort: 80, fallbackReason: "permission-denied", refusedBy: "host" },
    https: { port: 443, preferredPort: 443 },
  });

  files.set(
    path,
    JSON.stringify({
      mode: "socket-helper",
      httpPort: 80,
      httpsPort: 443,
      helperInstalled: true,
      socketsActive: true,
      bindHttpPort: 38080,
      bindHttpsPort: 38443,
      fingerprint,
    }),
  );
  expect(await Effect.runPromise(selection)).toEqual({
    mode: "helper",
    bindAddress: "127.0.0.1",
    http: { port: 80, preferredPort: 80 },
    https: { port: 443, preferredPort: 443 },
  });

  files.set(path, JSON.stringify({ mode: "needs-helper", httpPort: 8080, httpsPort: 8443, fingerprint }));
  expect(await Effect.runPromise(selection)).toEqual({
    mode: "needs-helper",
    bindAddress: "127.0.0.1",
    http: { port: 8080, preferredPort: 80, fallbackReason: "permission-denied", refusedBy: "host" },
    https: { port: 8443, preferredPort: 443, fallbackReason: "permission-denied", refusedBy: "host" },
  });
});
