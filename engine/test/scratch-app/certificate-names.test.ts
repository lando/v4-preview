import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaError } from "@lando/sdk/errors";
import {
  type AppPlan,
  GlobalConfig,
  LandofileShape,
  SCRATCH_PLAN_EXTENSION_KEY,
  ServiceName,
} from "@lando/sdk/schema";
import { ConfigService, PathsService } from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { CertificateAuthorityResolver } from "../../src/plugins/certificate-authority-resolver.ts";
import { applyScratchHostnames } from "../../src/scratch-app/hostnames.ts";
import { appPlannerCertsPaths, planAppPlannerCerts } from "../services/app-planner-certs-harness.ts";

const id = "scratch-shop-a1b2c3";
const node = { type: "node:22", certs: true, port: 3000 };
const config = Schema.decodeUnknownSync(GlobalConfig)({ proxy: { defaultDomain: "lndo.site" } });
const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
);

const withScratch = async (
  input: {
    readonly services: Readonly<Record<string, unknown>>;
    readonly hostnames?: ReadonlyArray<string>;
  },
  use: (scratch: AppPlan, paths: ReturnType<typeof appPlannerCertsPaths>) => Promise<void>,
) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-scratch-certs-"));
  try {
    const paths = appPlannerCertsPaths({ appRoot, cacheRoot: join(appRoot, "cache") });
    await mkdir(join(paths.scratchDir, id, "root"), { recursive: true });
    const planned = await planAppPlannerCerts({
      appRoot,
      cacheRoot: join(appRoot, "cache"),
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: id,
        runtime: 4,
        services: input.services,
      }),
      kind: "scratch",
    });
    const stamped = {
      ...planned,
      extensions: { ...planned.extensions, [SCRATCH_PLAN_EXTENSION_KEY]: { id, projectRoot: planned.root } },
    };
    await use(
      await Effect.runPromise(
        applyScratchHostnames(stamped, { hostnames: input.hostnames ?? [] }).pipe(
          Effect.provide(configLayer),
        ),
      ),
      paths,
    );
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

/** What every generated leaf names besides the hostnames under test. */
const internalNames = (service: string) => [
  "127.0.0.1",
  "localhost",
  service,
  `${service}.s--${id}.internal`,
];
const sans = (plan: AppPlan, service = "web") =>
  [...(plan.services[ServiceName.make(service)]?.certs?.sans ?? [])].sort();

test.each([
  ["the default route", { web: node }, [`web.s--${id}.lndo.site`]],
  ["an authored route", { web: { ...node, routes: ["shop.example.test"] } }, [`shop--${id}.example.test`]],
  [
    "a wildcard route",
    { web: { ...node, routes: ["*.shop.lndo.site", "api*.shop.lndo.site"] } },
    [`*.shop--${id}.lndo.site`],
  ],
  [
    "a hostname shared by two routes",
    { web: { ...node, routes: ["web.shop.lndo.site/one", "web.shop.lndo.site/two"] } },
    [`web.shop--${id}.lndo.site`],
  ],
  ["a service with no route", { web: { type: "node:22", certs: true, routes: [] } }, []],
  [
    "a name the container answers to itself",
    { web: { ...node, hostnames: ["db.custom.test", "web.shop.lndo.site"], routes: ["web.shop.lndo.site"] } },
    ["db.custom.test", "web.shop.lndo.site", `web.shop--${id}.lndo.site`],
  ],
] as const)(
  "a scratch certificate covers exactly the published hostnames: %s",
  async (_label, services, names) => {
    await withScratch({ services }, async (scratch) => {
      expect(sans(scratch)).toEqual([...internalNames("web"), ...names].sort());
    });
  },
);

test("two services that share a hostname both cover the renamed one", async () => {
  await withScratch(
    {
      services: {
        web: { ...node, routes: ["web.shop.lndo.site/one"] },
        api: { ...node, routes: ["web.shop.lndo.site/two"] },
      },
    },
    async (scratch) => {
      for (const service of ["web", "api"])
        expect(sans(scratch, service)).toEqual(
          [...internalNames(service), `web.shop--${id}.lndo.site`].sort(),
        );
    },
  );
});

test("a preserved hostname stays on the certificate next to a renamed one", async () => {
  await withScratch(
    {
      services: { web: { ...node, routes: ["keep.shop.lndo.site", "move.shop.lndo.site"] } },
      hostnames: ["keep.shop.lndo.site"],
    },
    async (scratch) => {
      expect(sans(scratch)).toEqual(
        [...internalNames("web"), "keep.shop.lndo.site", `move.shop--${id}.lndo.site`].sort(),
      );
    },
  );
});

test("apply requests the renamed names for the leaf the scratch service mounts", async () => {
  await withScratch({ services: { web: node } }, async (scratch, paths) => {
    const requested: { readonly cn: string; readonly sans: ReadonlyArray<string> }[] = [];
    const caId = scratch.services[ServiceName.make("web")]?.certs?.caId ?? "missing";
    const stop = new CaError({ caId, message: "Request recorded.", remediation: "None." });
    const failure = await Effect.runPromise(
      prepareServiceCertificates(scratch).pipe(
        Effect.provideService(PathsService, paths),
        Effect.provideService(
          CertificateAuthorityResolver,
          CertificateAuthorityResolver.of({
            resolve: Effect.succeed({
              id: caId,
              setup: () => Effect.die("unused"),
              root: Effect.succeed({ certificate: TEST_CERTIFICATES.rootA, trusted: true }),
              trustStores: Effect.succeed([]),
              issueCert: (spec) =>
                Effect.sync(() => requested.push(spec)).pipe(Effect.andThen(Effect.fail(stop))),
            }),
          }),
        ),
        Effect.flip,
      ),
    );
    expect(failure).toMatchObject({ _tag: "CaError", cause: stop });
    expect(requested.map((spec) => ({ cn: spec.cn, sans: [...spec.sans].sort() }))).toEqual([
      { cn: `web.s--${id}.internal`, sans: [...internalNames("web"), `web.s--${id}.lndo.site`].sort() },
    ]);
  });
});
