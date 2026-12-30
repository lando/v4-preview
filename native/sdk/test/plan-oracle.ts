// Reference implementation of the example's defaults. Use the same provider-free
// app resolution as acceptance/oracle/plan.ts, with an explicit API 4 plugin.
import "@lando/core/bundled-plugins";
import { openLandoRuntime } from "@lando/core";
import { resolveDesiredAppTarget } from "@lando/engine/landofile/app-resolution";
import { PluginManifest, PortNumber } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

const root = process.argv[2];
if (!root) throw new Error("usage: plan-oracle.ts APP_DIR");
process.chdir(root);
const image: ServiceFeatureDefinition = {
  id: "garden.image",
  priority: 100,
  apply: (ctx) =>
    Effect.sync(() => {
      ctx.setArtifact({ kind: "ref", ref: ctx.normalizedConfig.image ?? "nginx:alpine" });
    }),
};
const garden: ServiceType = {
  id: "garden",
  name: "Garden",
  base: "l337",
  schema: Schema.Unknown,
  plannedPort: (service) => service.port ?? PortNumber.make(80),
  resolve: ({ service }) =>
    Effect.succeed({
      base: "l337",
      normalizedConfig: service,
      features: [{ id: image.id }],
    }),
};
const manifest = Schema.decodeUnknownSync(PluginManifest)({
  api: 4,
  name: "@garden/tools",
  version: "1.0.0",
  contributes: { serviceTypes: [garden.id], serviceFeatures: [image.id] },
});
const entry = {
  name: manifest.name,
  manifest,
  serviceTypes: new Map([[garden.id, garden]]),
  serviceFeatures: new Map([[image.id, image]]),
};
const { plan } = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* openLandoRuntime({
        bootstrap: "app",
        cwd: root,
        plugins: { policy: "bundled-only", manifests: [{ manifest, entry }] },
      });
      return yield* runtime.run(resolveDesiredAppTarget("declared-first", "create"));
    }),
  ),
);
const services = Object.values(plan.services).map((service) => {
  if (service.artifact?.kind !== "ref") throw new Error("Expected a reference image");
  return {
    name: service.name,
    typeId: service.serviceTypeId,
    image: service.artifact.ref,
    port: service.plannedPort,
  };
});
await Bun.write(Bun.stdout, `${JSON.stringify(services)}\n`);
