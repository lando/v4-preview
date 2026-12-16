import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  CertificateName,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { appOutputEnvironmentNames, registerProviderOutput } from "../../src/providers/output-redaction.ts";

const cache = ServiceName.make("cache");
const cacheKeyPath = "/etc/lando/certs/leaf/cache.key";

const planWithCertificate = (environment: ServicePlan["environment"]): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("names"),
    name: "names",
    slug: "names",
    root: AbsolutePath.make("/tmp/names"),
    services: {
      [cache]: makeServicePlanFixture({
        name: cache,
        type: "node",
        provider: ProviderId.make("test"),
        environment,
        certs: {
          cn: CertificateName.make("cache.names.internal"),
          sans: [CertificateName.make("cache"), CertificateName.make("cache.names.internal")],
          caId: "mkcert",
        },
        mounts: [
          {
            type: "bind",
            source: "/host/certs/cache.key",
            target: PortablePath.make(cacheKeyPath),
            readOnly: true,
            realization: "passthrough",
          },
        ],
      }),
    },
    primaryService: cache,
  });

test.each([
  { _tag: "SecretRef", reference: "CACHE_KEY" },
  { _tag: "BoundText", parts: ["literal-", { reference: "CACHE_KEY", encoding: "raw" }] },
] as const)("requests a deferred LANDO_SERVICE_KEY secret reference for a certificate service", (value) => {
  const plan = planWithCertificate({ LANDO_SERVICE_KEY: value });

  expect(appOutputEnvironmentNames([plan])).toEqual({ cache: ["LANDO_SERVICE_KEY"] });
});

test("leaves the planned LANDO_SERVICE_KEY path readable in provider output", async () => {
  const plan = planWithCertificate({
    LANDO_SERVICE_KEY: cacheKeyPath,
    DB_PASSWORD: "db-private",
  });
  const redaction = makeRedactionService();
  // When provider output is registered for the plan
  const output = await Effect.runPromise(
    Effect.gen(function* () {
      yield* registerProviderOutput({
        target: { app: plan.id, plan },
        appliedPlans: [],
        provider: {
          ...TestRuntimeProvider,
          readAppEnvironment: () => Effect.succeed([]),
        },
      });
      return (yield* redaction.forProfile("secrets")).redactString(`${cacheKeyPath} db-private`);
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  // Then the planned path stays readable while the ordinary secret is masked
  expect(output).toBe(`${cacheKeyPath} [redacted]`);
});
