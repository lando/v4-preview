import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { makeTraefikRouterService } from "@lando/proxy-traefik";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  GlobalConfig,
  LandofileShape,
  SCRATCH_PLAN_EXTENSION_KEY,
  ServiceName,
  landoServiceNetworkAttachments,
} from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { makePluginStateStore } from "../../src/plugins/context-state.ts";
import { applyScratchHostnames } from "../../src/scratch-app/hostnames.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { appPlannerCertsPaths, planAppPlannerCerts } from "../services/app-planner-certs-harness.ts";
import {
  makeRouterStateStore,
  observeRouterTlsPeer,
  routerCertificateAuthority,
} from "../subsystems/proxy/router-state-fixture.ts";
import { makeTraefikApiFixture } from "../subsystems/proxy/traefik-api-fixture.ts";

const id = "scratch-shop-a1b2c3";
const web = ServiceName.make("web");
const userAlias = `web.${id}.internal`;
const scratchAlias = `web.s--${id}.internal`;

let base: string;
let user: AppPlan;
let scratch: AppPlan;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "lando-same-id-"));
  const appRoot = join(base, "app");
  const cacheRoot = join(base, "cache");
  await mkdir(appRoot, { recursive: true });
  await mkdir(join(appPlannerCertsPaths({ appRoot, cacheRoot }).scratchDir, id, "root"), {
    recursive: true,
  });
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: id,
    runtime: 4,
    services: {
      web: { type: "node:22", certs: true, port: 3000, routes: [`web.${id}.lndo.site`] },
    },
  });
  const plan = (kind: "user" | "scratch") => planAppPlannerCerts({ appRoot, cacheRoot, landofile, kind });
  user = await plan("user");
  const planned = await plan("scratch");
  const config = Schema.decodeUnknownSync(GlobalConfig)({ proxy: { defaultDomain: "lndo.site" } });
  scratch = await Effect.runPromise(
    applyScratchHostnames(
      { ...planned, extensions: { ...planned.extensions, [SCRATCH_PLAN_EXTENSION_KEY]: { id } } },
      { hostnames: [] },
    ).pipe(
      Effect.provide(
        Layer.succeed(
          ConfigService,
          ConfigService.of({ load: Effect.succeed(config), get: (key) => Effect.succeed(config[key]) }),
        ),
      ),
    ),
  );
});
afterAll(() => rm(base, { recursive: true, force: true }));

const service = (plan: AppPlan) => {
  const planned = plan.services[web];
  if (planned === undefined) throw new Error("expected a planned web service");
  return planned;
};
const dnsAliases = (plan: AppPlan) =>
  landoServiceNetworkAttachments(plan, service(plan)).flatMap(({ aliases }) => aliases);

test("a scratch app and a user app named like its id share the id but no internal name", () => {
  expect([scratch.id, scratch.slug]).toEqual([user.id, user.slug]);
  expect(dnsAliases(user)).toContain(userAlias);
  expect(dnsAliases(user)).not.toContain(scratchAlias);
  expect(dnsAliases(scratch)).toContain(scratchAlias);
  expect(dnsAliases(scratch)).not.toContain(userAlias);
});

test("each app's certificate covers its own internal name and not the other's", () => {
  expect(service(user).certs?.sans).toContain(userAlias);
  expect(service(user).certs?.sans).not.toContain(scratchAlias);
  expect(service(scratch).certs?.sans).toContain(scratchAlias);
  expect(service(scratch).certs?.sans).not.toContain(userAlias);
});

const httpRoutes = (plan: AppPlan) => plan.routes.map((route) => ({ ...route, scheme: "http" as const }));

test("the router serves both apps at once, each hostname from its own container", async () => {
  const files = new Map<string, string>();
  const names = (path: string) =>
    [...files.keys()]
      .filter((file) => file.startsWith(`${path}/`))
      .map((file) => file.slice(path.length + 1));
  const dynamic = "/lando/global/proxy-traefik/dynamic";
  const runtime = makeTraefikApiFixture(
    {
      readDir: (path) => Effect.sync(() => names(path)),
      readText: (path) => Effect.sync(() => files.get(path) ?? ""),
    },
    dynamic,
  );
  const write = (path: string, content: unknown) => Effect.sync(() => void files.set(path, String(content)));
  const router = makeTraefikRouterService({
    stateStore: makeRouterStateStore(),
    readTraefikState: () => Effect.succeed("running"),
    httpClient: runtime.httpClient,
    probeBind: () => Effect.succeed({ kind: "success" }),
    certificateAuthority: routerCertificateAuthority,
    observeTlsPeer: observeRouterTlsPeer,
    fileSystem: {
      mkdir: () => Effect.void,
      exists: (path) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path) => Effect.succeed(names(path)),
      readText: (path) => Effect.succeed(files.get(path) ?? ""),
      writeAtomic: write,
      writeSecretAtomic: write,
      remove: (path) => Effect.sync(() => void files.delete(path)),
    },
    paths: { platform: "linux", globalAppRoot: "/lando/global" },
    probeForward: () => Effect.succeed({ kind: "success" }),
    globalApp: {
      ownedPublishPorts: runtime.ownedPublishPorts,
      ensureRunning: () =>
        Effect.succeed([
          {
            name: "traefik",
            state: "running",
            endpoints: ["http://127.0.0.1:38080", "https://127.0.0.1:38443"],
          },
        ]),
    },
  });
  await Effect.runPromise(Effect.scoped(router.setup({ defaultDomain: "lndo.site" })));
  await Effect.runPromise(router.applyRoutes(httpRoutes(user), routeOwnerFromPlan(user)));
  await Effect.runPromise(router.applyRoutes(httpRoutes(scratch), routeOwnerFromPlan(scratch)));

  const published = (plan: AppPlan) =>
    files.get(`${dynamic}/routes-${routeOwnerFromPlan(plan).ownerKey}.yml`) ?? "";
  const hostname = (plan: AppPlan) => plan.routes[0]?.hostname ?? "missing";
  expect(hostname(user)).toBe(`web.${id}.lndo.site`);
  expect(hostname(scratch)).not.toBe(hostname(user));
  expect(published(user)).toContain(hostname(user));
  expect(published(user)).toContain(`://${userAlias}:3000`);
  expect(published(user)).not.toContain(scratchAlias);
  expect(published(scratch)).toContain(hostname(scratch));
  expect(published(scratch)).toContain(`://${scratchAlias}:3000`);
  expect(published(scratch)).not.toContain(userAlias);
});

test.each(["per-app", "record"] as const)(
  "both applied plans are recorded, listed and removed independently (%s)",
  async (layout) => {
    const providerId = layout === "record" ? "podman" : "lando";
    const stateDir = join(base, `state-${layout}`);
    const state = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make(stateDir),
      ownerOnlyFileAccess,
    );
    const store =
      layout === "record"
        ? makeAppliedPlanStore({ providerId, layout })
        : makeAppliedPlanStore({ providerId, layout });
    const load = (kind: "user" | "scratch") =>
      Effect.runPromise(store.loadAppliedPlanStrict(state, { id: AppId.make(id), kind }));
    for (const first of [user, scratch]) {
      const second = first === user ? scratch : user;
      await Effect.runPromise(store.persistAppliedPlan(state, first));
      await Effect.runPromise(store.persistAppliedPlan(state, second));
      expect((await load("user"))?.root).toBe(user.root);
      expect((await load("scratch"))?.root).toBe(scratch.root);

      await Effect.runPromise(store.removeAppliedPlan(state, first));
      expect(await load(first === user ? "user" : "scratch")).toBeUndefined();
      expect((await load(first === user ? "scratch" : "user"))?.root).toBe(second.root);
      await Effect.runPromise(store.removeAppliedPlan(state, second));
    }
  },
);
