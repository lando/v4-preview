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
import { expectInvalidMarker } from "../../../scripts/guides/fixture-marker.ts";
import { classifyFixtureLandofileName } from "../../../scripts/lint-guides-yaml-fixtures.ts";
import { testStateStoreLayer } from "../_support/landofile-layer.ts";
import { approvedTypeScriptFixtureLayer } from "../_support/project-approval.ts";
import { withCwd } from "../_support/temp-cwd.ts";

const root = resolve(import.meta.dir, "../../..");
const fixtures = [
  ...new Bun.Glob("docs/guides/**/fixtures/**/.lando*.{yml,yaml}").scanSync({ cwd: root, dot: true }),
].sort();
const catalog = Plugins.layerWith({ user: false, app: false });
const defaultPaths = makeLandoPaths();
const parityFixtures = new Set<string>();

for (const fixture of fixtures) {
  const path = resolve(root, fixture);
  if (classifyFixtureLandofileName(basename(path)) !== "full") continue;
  const marker = expectInvalidMarker(await Bun.file(path).text());
  if (marker?.stage === "schema") continue;
  const cwd = dirname(path);
  const hasTypeScriptForm = await Bun.file(resolve(cwd, ".lando.ts")).exists();
  // The embedding scenario supplies this fixture's checked-in user profile as its configuration root.
  const paths =
    fixture === "docs/guides/includes-and-lockfile/fixtures/user-profile-demo/.lando.yml"
      ? makeLandoPaths({ userConfRoot: resolve(cwd, "profile-home") })
      : defaultPaths;
  const projectFiles = Layer.mergeAll(
    BunFileSystem.layer,
    Layer.succeed(PathsService, paths),
    approvedTypeScriptFixtureLayer(cwd),
  );
  const { lint, declaration } = await Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      const declarations: Array<{
        readonly provider: ProviderId;
        readonly capabilities: ProviderCapabilities | undefined;
      }> = [];
      const lint = yield* appConfigLint({ cwd }).pipe(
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
  if (marker?.stage === "app-lint" || (Result.isSuccess(lint) && !lint.success.valid)) {
    const label =
      marker === undefined ? "unmarked guide fixture passes lint" : "guide fixture fails lint as expected";
    test(`${label}: ${fixture}`, () => {
      if (Result.isFailure(lint)) throw lint.failure;
      const failures = lint.success.violations.filter((issue) => issue.severity === "error");
      const violations = failures.map(({ rule, path }) => `${rule}@${path.join(".") || "."}`);
      expect(
        { valid: lint.success.valid, violations: [...new Set(violations)].sort() },
        failures
          .map(({ rule, path, message }) => `${rule} at ${path.join(".") || "."}: ${message}`)
          .join("\n"),
      ).toEqual({ valid: marker === undefined, violations: [...(marker?.violations ?? [])].sort() });
    });
    continue;
  }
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

  if (Result.isSuccess(lint)) parityFixtures.add(fixture);

  test(`lint-clean guide fixture plans: ${fixture}`, async () => {
    if (Result.isFailure(lint)) throw lint.failure;
    const planned = await withCwd(
      cwd,
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const snapshot = yield* lintLandofileSnapshot({ cwd });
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
            Effect.provide(projectFiles),
            Effect.provide(testStateStoreLayer),
          ),
        ),
      [cwd],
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
