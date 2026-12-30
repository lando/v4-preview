// Test and code generation only. Never plan a caller-supplied Landofile here.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Registry from "@lando/engine/plugins/registry";
import * as FS from "@lando/engine/services/file-system";
import * as Planner from "@lando/engine/services/planner";
import { plugin as lando4 } from "@lando/lando4";
import { makeLandoPaths } from "@lando/paths";
import { parseLandofile } from "@lando/sdk/landofile";
import { LandofileShape, effectiveReadiness } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { plugin } from "@lando/service-lando";
import { Effect, Layer, Schema } from "effect";
import { renderRecipeFixture } from "../../core/src/recipes/recipe-fixture.ts";
import { compileTestLandofile } from "../../plugins/service-lando/test/support/compiled-landofile.ts";

const repositoryRoot = resolve(import.meta.dir, "../..");
const encoder = await lando4.configTranslators.get("lando4")();

export async function rendered(id) {
  const text = await Effect.runPromise(
    renderRecipeFixture({
      specPath: "recipe-fixture.yml",
      content: `recipe: ${id}\nname: fixture\n`,
      repositoryRoot,
      encoder,
    }),
  );
  const doc = await Effect.runPromise(
    parseLandofile({ file: ".lando.yml", cwd: repositoryRoot, content: text }),
  );
  return {
    name: "fixture",
    recipe: doc.recipe,
    ...(doc.primary ? { primary: doc.primary } : {}),
    services: doc.services ?? {},
  };
}

export async function defaults(id) {
  const doc = await rendered(id);
  // Only literal recipe options. Leave app/domain interpolation to Blood.
  const services = JSON.parse(JSON.stringify(doc.services ?? {}), (_, value) =>
    typeof value === "string"
      ? value.replace(/\{\{ recipe\.(\w+) \}\}/g, (_, key) => {
          const option = doc.recipe.options[key];
          if (!["string", "number", "boolean"].includes(typeof option))
            throw Error(`Unexpected option ${id}.${key}`);
          return String(option);
        })
      : value,
  );
  return { name: "fixture", ...(doc.primary ? { primary: doc.primary } : {}), services };
}

export async function reference(config, includeMounts = false, nodeFiles = {}, observe = undefined) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "lando-static-"));
  try {
    process.chdir(root);
    // Synthetic inputs only, at fixed locations inside this fresh directory.
    if (nodeFiles.nvmrc !== undefined) writeFileSync(".nvmrc", nodeFiles.nvmrc);
    if (nodeFiles.engine !== undefined)
      writeFileSync("package.json", JSON.stringify({ engines: { node: nodeFiles.engine } }));
    const services = Object.fromEntries(
      Object.entries(config.services).map(([key, s]) => [
        key,
        {
          ...s,
          tls: { cert: false },
          ...(s.routes ? { routes: [{ hostname: "fixture.example.test" }] } : {}),
        },
      ]),
    );
    const doc = Schema.decodeUnknownSync(LandofileShape)({ ...config, services });
    const plan = await Effect.runPromise(
      planWithCapabilities(compileTestLandofile(doc), TestRuntimeProvider.capabilities).pipe(
        Effect.provide(Planner.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths())))),
        Effect.provide(FS.layer),
        Effect.provide(Registry.layerWith({ user: false, app: false }, [plugin])),
      ),
    );
    return {
      ...(observe ? { observation: observe(plan) } : {}),
      primary: plan.primaryService ?? "",
      services: Object.values(plan.services).map((s) => {
        const probe = effectiveReadiness(s);
        return {
          ...(includeMounts
            ? { mounts: s.mounts.map((m) => ({ kind: m.type, target: m.target, readOnly: m.readOnly })) }
            : {}),
          name: s.name,
          typeId: s.serviceTypeId,
          ...(!s.serviceTypeId
            ? { disableEndpoints: s.endpoints.length === 0 && s.routes.length === 0 }
            : {}),
          artifact: s.artifact.ref,
          plannedPort: s.plannedPort ?? null,
          readyProbe: probe !== undefined && probe.kind !== "none",
          dependsOn: s.dependsOn,
        };
      }),
    };
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
}
