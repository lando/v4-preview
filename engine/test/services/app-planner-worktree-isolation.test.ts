import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitLandofileYamlEither, parseLandofile } from "@lando/sdk/landofile";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { WORKTREE_ISOLATION_KEY, worktreeIsolation } from "../../src/planner/worktree-isolation.ts";
import { planAppPlannerCerts } from "./app-planner-certs-harness.ts";

test.each([
  { source: "main checkout", downstream: false },
  { source: "another managed worktree", downstream: true },
])("isolates shared route identities and host publications from $source", async ({ downstream }) => {
  const root = await mkdtemp(join(tmpdir(), "lando-worktree-isolation-"));
  try {
    const baseRoot = join(root, "main");
    await mkdir(baseRoot);
    const cacheRoot = join(root, "cache");
    const sharedRoutes = ["nested.web.lndo.site", "*.edge.example.test"];
    const base = await planAppPlannerCerts({
      appRoot: baseRoot,
      cacheRoot,
      landofile: Schema.decodeUnknownSync(LandofileShape)({
        name: "app",
        services: {
          web: { type: "node:22", routes: sharedRoutes, ports: ["0.0.0.0:8080:3000"] },
        },
      }),
    });
    const planWorktree = async (
      source: typeof base,
      { slug, extraPort, uniqueHost }: { slug: string; extraPort: number; uniqueHost: string },
    ) => {
      const appRoot = join(root, slug);
      const yaml = Result.getOrThrow(
        emitLandofileYamlEither({
          name: `app-${slug}`,
          [WORKTREE_ISOLATION_KEY]: worktreeIsolation(source, slug),
          services: {
            web: {
              type: "node:22",
              tls: { cert: true },
              routes: [...sharedRoutes, uniqueHost],
              ports: ["0.0.0.0:8080:3000", `${extraPort}:3001`, "8080:3002/udp"],
            },
            other: { type: "node:22" },
            worker: { from: "web", command: ["node", "worker.js"] },
          },
        }),
      );
      await mkdir(appRoot);
      const parsed = await Effect.runPromise(
        parseLandofile({ cwd: appRoot, file: join(appRoot, ".lando.local.yml"), content: yaml }),
      );
      return planAppPlannerCerts({
        appRoot,
        cacheRoot,
        landofile: Schema.decodeUnknownSync(LandofileShape)(parsed),
      });
    };
    await rm(baseRoot, { recursive: true, force: true });
    const source = downstream
      ? await planWorktree(base, { slug: "parent", extraPort: 8079, uniqueHost: "parent.example.test" })
      : base;
    const plan = await planWorktree(source, {
      slug: "feature",
      extraPort: 8081,
      uniqueHost: "unique.example.test",
    });

    expect(plan.routes.map(({ hostname }) => hostname)).toEqual([
      "nested.web--feature.lndo.site",
      "*.edge--feature.example.test",
      "unique.example.test",
      "other.app-feature.lndo.site",
    ]);
    const web = plan.services[ServiceName.make("web")];
    expect(web?.environment.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe("nested.web--feature.lndo.site");
    const worker = plan.services[ServiceName.make("worker")];
    expect(worker?.environment.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS).toBe("nested.web--feature.lndo.site");
    expect(web?.certs?.sans).toEqual([
      "web",
      "web.app-feature.internal",
      "nested.web--feature.lndo.site",
      "*.edge--feature.example.test",
      "unique.example.test",
      "localhost",
      "127.0.0.1",
    ]);
    expect(
      web?.endpoints.flatMap((endpoint) =>
        endpoint.kind === "published" ? [[endpoint.port, endpoint.publication.hostPort]] : [],
      ),
    ).toEqual([
      [3000, undefined],
      [3001, 8081],
      [3002, downstream ? undefined : 8080],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
