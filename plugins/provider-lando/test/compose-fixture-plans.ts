import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { loadLandofileFile } from "@lando/engine/services/landofile-live";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import type { LandoPaths } from "@lando/paths";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";

const fixturesRoot = resolve(import.meta.dir, "../../../core/test/fixtures/compose");

export interface ComposeFixture {
  readonly file: string;
  readonly service: string;
  readonly seedFiles?: Readonly<Record<string, string>>;
}

export const composeFixtureIds = [
  "long-form-mounts-ports",
  "healthcheck",
  "service-extensions",
  "simple-configfile",
  "simple-secretfile",
  "different-networks",
  "simple-network",
] as const;
export type ComposeFixtureId = (typeof composeFixtureIds)[number];

/** Vendored Compose files Lando runs. The live suite starts each one. */
export const composeFixtures: Readonly<Record<ComposeFixtureId, ComposeFixture>> = {
  "long-form-mounts-ports": { file: "corpus/long-form-mounts-ports.compose.yaml", service: "web" },
  healthcheck: { file: "corpus/healthcheck.compose.yaml", service: "gateway" },
  "service-extensions": { file: "corpus/service-extensions.compose.yaml", service: "worker" },
  "simple-configfile": {
    file: "upstream/simple_configfile.compose.yaml",
    service: "entry",
    seedFiles: { "test_config.txt": "fixture-config\n" },
  },
  "simple-secretfile": {
    file: "upstream/simple_secretfile.compose.yaml",
    service: "entry",
    seedFiles: { "test_secret.txt": "fixture secret canary\n" },
  },
  "different-networks": { file: "upstream/different_networks.compose.yaml", service: "entry" },
  "simple-network": { file: "upstream/simple_network.compose.yaml", service: "entry" },
};

const rewritePublishedPorts = (fixture: string, publishedPort: number): string =>
  fixture
    .replace(/^(\s*published:\s*["']?)8443(["']?\s*)$/gmu, `$1${publishedPort}$2`)
    .replace(/^(\s*-\s*)8080:8080(\s*)$/gmu, `$1${publishedPort}:8080$2`);

// The harness supplies node:22-alpine, whose default root user lives at /root.
// Keep home persistence enabled without asking the planner to guess image metadata.
// Upstream fixtures start with a Compose `version`, which a Landofile refuses.
const makeRunnableLandofile = (name: string, fixture: string, publishedPort: number): string =>
  `name: ${name}\nprovider: lando\n${rewritePublishedPorts(fixture, publishedPort)
    .replace(/^version:.*\n/mu, "")
    .replace(
      /^(\s*)image:.*$/gmu,
      '$1type: compose\n$1image: node:22-alpine\n$1user: root\n$1home:\n$1  path: /root\n$1command: ["node", "-e", "setInterval(() => {}, 1000)"]',
    )}`;

/** Write a Compose fixture into `appRoot` as a Landofile, then load and plan it as the CLI does. */
export const planComposeFixture = Effect.fnUntraced(function* (input: {
  readonly fixture: ComposeFixture;
  readonly appRoot: string;
  readonly name: string;
  readonly publishedPort: number;
  readonly capabilities: ProviderCapabilities;
  readonly paths: LandoPaths;
}) {
  const { fixture, appRoot } = input;
  const landofilePath = join(appRoot, ".lando.yml");
  yield* Effect.promise(async () => {
    for (const [path, contents] of Object.entries(fixture.seedFiles ?? {}))
      await writeFile(join(appRoot, path), contents);
    const source = await Bun.file(join(fixturesRoot, fixture.file)).text();
    await writeFile(landofilePath, makeRunnableLandofile(input.name, source, input.publishedPort));
  });
  const landofile = yield* loadLandofileFile(landofilePath).pipe(Effect.provide(makeTestStateStore().layer));
  const planner = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BunFileSystem.layer,
        PluginRegistryLayer.layerWith({ app: false, user: false }),
        Layer.succeed(PathsService, input.paths),
      ),
    ),
  );
  return yield* planWithCapabilities(landofile, input.capabilities).pipe(Effect.provide(planner));
});
