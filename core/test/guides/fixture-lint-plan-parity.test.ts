import { expect, test } from "bun:test";
import { basename, dirname, resolve } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { CertificateAuthorityResolver } from "@lando/engine/plugins/certificate-authority-resolver";
import * as Plugins from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { lintLandofileSnapshot } from "@lando/engine/services/landofile-live";
import * as Planner from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import type { ProviderCapabilities, ProviderId } from "@lando/sdk/schema";
import { PathsService, PluginRegistry } from "@lando/sdk/services";
import { makeTestCertificateAuthority, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { expectInvalidReason } from "../../../scripts/guides/fixture-marker.ts";
import { classifyFixtureLandofileName } from "../../../scripts/lint-guides-yaml-fixtures.ts";
import { testStateStoreLayer } from "../_support/landofile-layer.ts";
import { withCwd } from "../_support/temp-cwd.ts";

const root = resolve(import.meta.dir, "../../..");
const fixtures = [
  ...new Bun.Glob("docs/guides/**/fixtures/**/.lando*.{yml,yaml}").scanSync({ cwd: root, dot: true }),
].sort();
const catalog = Plugins.layerWith({ user: false, app: false });
const projectFiles = Layer.merge(BunFileSystem.layer, Layer.succeed(PathsService, makeLandoPaths()));
const parityFixtures = new Set<string>();

for (const fixture of fixtures) {
  const path = resolve(root, fixture);
  if (classifyFixtureLandofileName(basename(path)) !== "full") continue;
  // The guide linter checks that authored invalid markers still fail native validation.
  if (expectInvalidReason(await Bun.file(path).text()) !== undefined) continue;
  const hasTypeScriptForm = await Bun.file(resolve(dirname(path), ".lando.ts")).exists();
  const { lint, declaration } = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      const declarations: Array<{
        readonly provider: ProviderId;
        readonly capabilities: ProviderCapabilities | undefined;
      }> = [];
      const lint = yield* appConfigLint({ cwd: dirname(path) }).pipe(
        Effect.provideService(PluginRegistry, {
          ...registry,
          declaredProviderCapabilities: (provider, platform) => {
            const capabilities = registry.declaredProviderCapabilities?.(provider, platform);
            declarations.push({ provider, capabilities });
            return capabilities;
          },
        }),
        Effect.result,
      );
      // Lint asks for the selected provider first; later queries look for remediation candidates.
      return { lint, declaration: declarations[0] };
    }).pipe(Effect.provide(catalog), Effect.provide(projectFiles), Effect.provide(testStateStoreLayer)),
  );
  if (hasTypeScriptForm) {
    test(`lint rejects a YAML/TypeScript form conflict: ${fixture}`, () => {
      expect(lint).toMatchObject({ _tag: "Failure", failure: { _tag: "LandofileFormConflictError" } });
    });
    continue;
  }
  if (fixture === "docs/guides/storage/fixtures/share-storage-refused/.lando.yml") {
    test("lint surfaces global storage refusal as a command failure", () => {
      expect(lint).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "NotImplementedError", commandId: "landofile.parse" },
      });
    });
    continue;
  }

  if (Result.isSuccess(lint)) {
    if (!lint.success.valid) continue;
    // Offline planning is possible only when the selected provider declares capabilities.
    if (
      declaration?.capabilities === undefined &&
      lint.success.skipped?.some(
        (skip) => skip.stage === "planning" && skip.reason === "capabilities-undeclared",
      )
    )
      continue;
    parityFixtures.add(fixture);
  }

  test(`lint-clean guide fixture plans: ${fixture}`, async () => {
    if (Result.isFailure(lint)) throw lint.failure;
    const planned = await withCwd(
      dirname(path),
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const snapshot = yield* lintLandofileSnapshot({ cwd: dirname(path) });
            if (snapshot.resolved === undefined)
              throw new Error(`${fixture}: valid lint has no resolved Landofile`);
            const capabilities = declaration?.capabilities;
            if (capabilities === undefined)
              throw new Error(
                `${fixture}: valid lint has no captured capabilities for ${declaration?.provider}`,
              );
            return yield* planWithCapabilities(snapshot.resolved, capabilities).pipe(Effect.result);
          }).pipe(
            Effect.provide(
              Planner.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    catalog,
                    projectFiles,
                    Layer.succeed(CertificateAuthorityResolver, {
                      resolve: Effect.succeed(makeTestCertificateAuthority()),
                    }),
                  ),
                ),
              ),
            ),
            Effect.provide(catalog),
            Effect.provide(testStateStoreLayer),
          ),
        ),
      [dirname(path)],
    );
    expect(
      Result.isSuccess(planned),
      Result.isFailure(planned) ? `${fixture}: ${planned.failure.message}` : fixture,
    ).toBe(true);
  });
}

test("fixture parity includes project-file inference and local CA inputs", () => {
  expect(parityFixtures.has("docs/guides/node/fixtures/node-inference/.lando.yml")).toBe(true);
  expect(
    parityFixtures.has("docs/guides/corporate-network-trust/fixtures/local-ca-joins-bundle/.lando.yml"),
  ).toBe(true);
});
