import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GlobalConfig, LandofileShape, ServiceName } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { applyScratchHostnames } from "../../src/scratch-app/hostnames.ts";
import { appPlannerCertsPaths, planAppPlannerCerts } from "../services/app-planner-certs-harness.ts";

const id = "scratch-shop-a1b2c3";
const node = { type: "node:22", tls: { cert: true }, port: 3000 };
const config = Schema.decodeUnknownSync(GlobalConfig)({ router: { defaultDomain: "lndo.site" } });
const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
);

const certificateHostnames = async (web: Record<string, unknown>, hostnames: ReadonlyArray<string> = []) => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-scratch-certs-"));
  try {
    const cacheRoot = join(appRoot, "cache");
    await mkdir(join(appPlannerCertsPaths({ appRoot, cacheRoot }).scratchDir, id, "root"), {
      recursive: true,
    });
    const planned = await planAppPlannerCerts({
      appRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: id,
        runtime: 4,
        services: { web: { ...node, ...web } },
      }),
      kind: "scratch",
    });
    const scratch = await Effect.runPromise(
      applyScratchHostnames(planned, { hostnames }).pipe(Effect.provide(configLayer)),
    );
    const internal = new Set(["127.0.0.1", "localhost", "web", `web.${id}.internal`]);
    const sans = scratch.services[ServiceName.make("web")]?.certs?.sans ?? [];
    return sans.filter((name) => !internal.has(name)).sort();
  } finally {
    await rm(appRoot, { recursive: true, force: true });
  }
};

test.each([
  ["the default route", {}, [`web.${id}.lndo.site`]],
  ["a renamed route", { routes: ["shop.example.test"] }, [`shop--${id}.example.test`]],
  ["a renamed wildcard route", { routes: ["*.shop.lndo.site"] }, [`*.shop--${id}.lndo.site`]],
  [
    "a planned name the container also answers to",
    { hostnames: ["web.shop.lndo.site"], routes: ["web.shop.lndo.site"] },
    ["web.shop.lndo.site", `web.shop--${id}.lndo.site`],
  ],
])("a scratch certificate names the hostnames the scratch publishes: %s", async (_label, web, names) => {
  expect(await certificateHostnames(web)).toEqual([...names].sort());
});

test("a preserved hostname stays on the certificate next to a renamed one", async () => {
  expect(
    await certificateHostnames({ routes: ["keep.shop.lndo.site", "move.shop.lndo.site"] }, [
      "keep.shop.lndo.site",
    ]),
  ).toEqual(["keep.shop.lndo.site", `move.shop--${id}.lndo.site`]);
});
