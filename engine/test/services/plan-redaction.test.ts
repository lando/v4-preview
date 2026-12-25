import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  CertificateName,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { registerPlanRedaction } from "../../src/services/plan-redaction.ts";

test.each([
  [{ DB_PASSWORD: "wordpress" }, "[redacted] wordpress-seo override-tail", []],
  [{ OTHER_PASSWORD: "wordpress" }, "[redacted] wordpress-seo override-tail", []],
  [{ DB_PASSWORD: "override" }, "[redacted] wordpress-seo [redacted]-tail", ["override"]],
] as const)("registers lowered env %j without flattening plan tokens", async (env, expected, substring) => {
  const plan = makeAppPlanFixture({
    id: AppId.make("tier-plan"),
    name: "tier-plan",
    slug: "tier-plan",
    root: AbsolutePath.make("/tmp/tier-plan"),
    services: {},
    extensions: {
      "@lando/core/effective-tooling": { tasks: { run: { env: { DB_PASSWORD: "wordpress" } } } },
    },
    committedLiteralDigests: [sha256Hex("wordpress")],
  });
  const redaction = makeRedactionService();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const values = yield* registerPlanRedaction(plan, [env]);
      const redactor = yield* redaction.forProfile("secrets");
      return {
        substring: values.substring,
        text: redactor.redactString("wordpress wordpress-seo override-tail"),
      };
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(result).toEqual({ substring: [...substring], text: expected });
});

test("leaves a cert service's planned LANDO_SERVICE_KEY path readable while masking other secrets (#3646)", async () => {
  const cacheKeyPath = "/etc/lando/certs/leaf/cache.key";
  const cache = ServiceName.make("cache");
  const plan = makeAppPlanFixture({
    id: AppId.make("cert-plan"),
    name: "cert-plan",
    slug: "cert-plan",
    root: AbsolutePath.make("/tmp/cert-plan"),
    services: {
      [cache]: makeServicePlanFixture({
        name: cache,
        type: "node",
        provider: ProviderId.make("test"),
        environment: {
          LANDO_SERVICE_KEY: cacheKeyPath,
          DB_PASSWORD: "db-private",
        },
        certs: {
          cn: CertificateName.make("cache.cert-plan.internal"),
          sans: [CertificateName.make("cache"), CertificateName.make("cache.cert-plan.internal")],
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
  const redaction = makeRedactionService();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const values = yield* registerPlanRedaction(plan);
      const redactor = yield* redaction.forProfile("secrets");
      return {
        substring: values.substring,
        text: redactor.redactString(`${cacheKeyPath} db-private`),
      };
    }).pipe(Effect.provideService(RedactionService, redaction)),
  );
  expect(result.substring).not.toContain(cacheKeyPath);
  expect(result.text).toBe(`${cacheKeyPath} [redacted]`);
});
