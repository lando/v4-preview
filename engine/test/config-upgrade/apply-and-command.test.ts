import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { makeLandoPaths } from "@lando/paths";
import {
  ConfigUpgradeConflictError,
  ConfigUpgradeNotFoundError,
  ConfigUpgradeShadowError,
  ConfigUpgradeWriteDeniedError,
  LandofileWriteValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import type { ConfigUpgrade } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Context, Effect } from "effect";
import { applyConfigUpgradeEdits } from "../../src/config-upgrade/apply.ts";
import {
  dismissConfigUpgrade,
  markConfigUpgradeShown,
  readConfigUpgradeReceipts,
} from "../../src/config-upgrade/state.ts";
import { appConfigUpgrade } from "../../src/operations/app-config-upgrade.ts";
import * as TestLandofileServiceLayer from "../services/landofile-layer.ts";
import {
  FIXTURE_UPGRADE_ID,
  fixturePluginModule,
  fixtureUpgrade,
  fixtureUpgradeConflict,
} from "./fixture.ts";

const phpApp = `# keep this comment
name: fixture-upgrade
services:
  web:
    type: php:8.3
    # web stays
  cli:
    type: php:8.3
  node:
    type: node:20
`;

let root = "";
let state: ReturnType<typeof makeTestStateStore>;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-upgrade-")));
  await Bun.write(join(root, ".lando.yml"), phpApp);
  state = makeTestStateStore();
});
afterEach(() => rm(root, { recursive: true, force: true }));

const graph = (upgrades = [fixtureUpgrade]) =>
  PluginContributionGraph.of({
    plugins: [
      {
        source: "bundled",
        manifest: fixturePluginModule(upgrades).manifest,
        entry: fixturePluginModule(upgrades),
      },
    ],
    globalPlugins: [],
    certificateAuthorities: [],
    commands: [],
    hostContext: Context.empty(),
  });

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, upgrades = [fixtureUpgrade]): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PrivateFileAccessService.layer),
      Effect.provide(TestLandofileServiceLayer.layer),
      Effect.provide(state.layer),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provideService(PluginContributionGraph, graph(upgrades)),
    ) as Effect.Effect<A, E>,
  );

const applyDirect = (options?: {
  readonly dryRun?: boolean;
  readonly local?: boolean;
  readonly services?: ReadonlyArray<string>;
  readonly upgrade?: ConfigUpgrade;
}) =>
  provide(
    applyConfigUpgradeEdits({
      root,
      upgrade: options?.upgrade ?? fixtureUpgrade,
      services: options?.services ?? ["cli", "web"],
      dryRun: options?.dryRun === true,
      local: options?.local === true,
    }),
  );

const variantWeb = `# keep this comment
name: fixture-upgrade
variants:
  - config:
      services:
        web:
          type: php:8.3
          environment:
            LANDO_FIXTURE_UPGRADE: "9"
          volumes:
            - data:/data
`;

const fixtureUnset: ConfigUpgrade = {
  ...fixtureUpgrade,
  id: "fixture.example-unset",
  reason: "Remove a fixture environment key on matching PHP 8.3 services.",
  changes: [{ op: "unset", path: "environment.LANDO_FIXTURE_UPGRADE" }],
};

const fixtureAppend: ConfigUpgrade = {
  ...fixtureUpgrade,
  id: "fixture.example-append",
  reason: "Append a fixture volume on matching PHP 8.3 services.",
  changes: [{ op: "append", path: "volumes", value: "data:/data" }],
};

describe("applyConfigUpgradeEdits", () => {
  test("writes only the changed key under each matched service and keeps comments", async () => {
    const result = await applyDirect();
    expect(result).toMatchObject({ changed: true, dryRun: false, file: join(root, ".lando.yml") });
    const text = await Bun.file(join(root, ".lando.yml")).text();
    expect(text).toContain("# keep this comment");
    expect(text).toContain("# web stays");
    expect(text).not.toContain("type: php:8.3\n    type:");
    const parsed = Bun.YAML.parse(text) as {
      readonly services: Record<
        string,
        { readonly type?: string; readonly environment?: Record<string, string> }
      >;
    };
    expect(parsed.services.web).toMatchObject({
      type: "php:8.3",
      environment: { LANDO_FIXTURE_UPGRADE: "1" },
    });
    expect(parsed.services.cli).toMatchObject({
      type: "php:8.3",
      environment: { LANDO_FIXTURE_UPGRADE: "1" },
    });
    expect(parsed.services.node?.environment).toBeUndefined();
  });

  test("fills absent values only and treats a second apply as a no-op", async () => {
    await Bun.write(
      join(root, ".lando.yml"),
      `name: fixture-upgrade
services:
  web:
    type: php:8.3
    environment:
      LANDO_FIXTURE_UPGRADE: "9"
`,
    );
    const skipped = await applyDirect({ services: ["web"] });
    expect(skipped.changed).toBe(false);
    expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text())).toMatchObject({
      services: { web: { environment: { LANDO_FIXTURE_UPGRADE: "9" } } },
    });

    await Bun.write(join(root, ".lando.yml"), phpApp);
    await applyDirect();
    const again = await applyDirect();
    expect(again.changed).toBe(false);
  });

  test("writes only the changed key for a service that is not copied from a recipe type", async () => {
    await Bun.write(join(root, ".lando.yml"), "name: fixture-upgrade\n");
    const result = await applyDirect({ services: ["appserver"] });
    expect(result.changed).toBe(true);
    expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text())).toEqual({
      name: "fixture-upgrade",
      services: { appserver: { environment: { LANDO_FIXTURE_UPGRADE: "1" } } },
    });
  });

  test("dry-run previews without writing", async () => {
    const result = await applyDirect({ dryRun: true });
    expect(result).toMatchObject({ changed: true, dryRun: true });
    expect(await Bun.file(join(root, ".lando.yml")).text()).toBe(phpApp);
  });

  test("writes .lando.local.yml with local targeting", async () => {
    const result = await applyDirect({ local: true });
    expect(result.file).toBe(join(root, ".lando.local.yml"));
    expect(await Bun.file(join(root, ".lando.yml")).text()).toBe(phpApp);
    expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.local.yml")).text())).toMatchObject({
      services: {
        web: { environment: { LANDO_FIXTURE_UPGRADE: "1" } },
        cli: { environment: { LANDO_FIXTURE_UPGRADE: "1" } },
      },
    });
  });

  test("does not write --local when the canonical file already has the value", async () => {
    await Bun.write(
      join(root, ".lando.yml"),
      `name: fixture-upgrade
services:
  web:
    type: php:8.3
    environment:
      LANDO_FIXTURE_UPGRADE: "1"
`,
    );
    const result = await applyDirect({ local: true, services: ["web"] });
    expect(result.changed).toBe(false);
    expect(await Bun.file(join(root, ".lando.local.yml")).exists()).toBe(false);
  });

  test("does not write --local when a lower layer already has the value", async () => {
    await Bun.write(
      join(root, ".lando.base.yml"),
      `name: fixture-upgrade
services:
  web:
    type: php:8.3
    environment:
      LANDO_FIXTURE_UPGRADE: "1"
`,
    );
    const result = await applyDirect({ local: true, services: ["web"] });
    expect(result.changed).toBe(false);
    expect(await Bun.file(join(root, ".lando.local.yml")).exists()).toBe(false);
  });

  test("refuses when a higher layer would shadow the change", async () => {
    await Bun.write(
      join(root, ".lando.local.yml"),
      "services:\n  web:\n    environment:\n      LANDO_FIXTURE_UPGRADE: local\n",
    );
    await expect(applyDirect({ services: ["web"] })).rejects.toBeInstanceOf(ConfigUpgradeShadowError);
    expect(await Bun.file(join(root, ".lando.yml")).text()).toBe(phpApp);
  });

  test("refuses TypeScript Landofiles and prints the YAML snippet to add by hand", async () => {
    await rm(join(root, ".lando.yml"));
    await Bun.write(
      join(root, ".lando.ts"),
      'export default { name: "fixture-upgrade", services: { web: { type: "php:8.3" } } };\n',
    );
    try {
      await applyDirect({ services: ["web"] });
      throw new Error("expected TypeScript refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(NotImplementedError);
      expect((error as NotImplementedError).remediation).toContain("Add this YAML by hand:");
      expect((error as NotImplementedError).remediation).toContain("LANDO_FIXTURE_UPGRADE");
    }
  });

  test("set on a variant-defined service does not overwrite an existing value", async () => {
    await Bun.write(join(root, ".lando.yml"), variantWeb);
    const skipped = await applyDirect({ services: ["web"] });
    expect(skipped.changed).toBe(false);
    expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text())).toMatchObject({
      variants: [
        {
          config: {
            services: {
              web: { environment: { LANDO_FIXTURE_UPGRADE: "9" } },
            },
          },
        },
      ],
    });
  });

  test("unset on a variant-defined service removes an existing value", async () => {
    await Bun.write(join(root, ".lando.yml"), variantWeb);
    const result = await applyDirect({ services: ["web"], upgrade: fixtureUnset });
    expect(result.changed).toBe(true);
    const parsed = Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text()) as {
      readonly variants: ReadonlyArray<{
        readonly config: {
          readonly services: {
            readonly web: {
              readonly type?: string;
              readonly environment?: Record<string, string>;
              readonly volumes?: ReadonlyArray<string>;
            };
          };
        };
      }>;
    };
    expect(parsed.variants[0]?.config.services.web.type).toBe("php:8.3");
    expect(parsed.variants[0]?.config.services.web.environment?.LANDO_FIXTURE_UPGRADE).toBeUndefined();
    expect(parsed.variants[0]?.config.services.web.volumes).toEqual(["data:/data"]);
  });

  test("append on a variant-defined service does not duplicate an existing list entry", async () => {
    await Bun.write(join(root, ".lando.yml"), variantWeb);
    const skipped = await applyDirect({ services: ["web"], upgrade: fixtureAppend });
    expect(skipped.changed).toBe(false);
    expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text())).toMatchObject({
      variants: [
        {
          config: {
            services: {
              web: { volumes: ["data:/data"] },
            },
          },
        },
      ],
    });
  });

  test("refuses YAML anchors and prints the snippet", async () => {
    await Bun.write(
      join(root, ".lando.yml"),
      `name: fixture-upgrade
services:
  web: &php
    type: php:8.3
  cli: *php
`,
    );
    try {
      await applyDirect({ services: ["cli", "web"] });
      throw new Error("expected anchor refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(LandofileWriteValidationError);
      expect((error as LandofileWriteValidationError).remediation).toContain("Add this YAML by hand:");
    }
  });
});

describe("appConfigUpgrade", () => {
  test("lists pending upgrades as JSON-shaped data", async () => {
    const result = await provide(appConfigUpgrade({ cwd: root }));
    expect(result).toEqual({
      upgrades: [
        {
          id: FIXTURE_UPGRADE_ID,
          reason: fixtureUpgrade.reason,
          docsUrl: "https://example.invalid/fixture-upgrade",
          rebuild: true,
          services: ["cli", "web"],
          status: "pending",
          command: `lando app:config:upgrade ${FIXTURE_UPGRADE_ID}`,
        },
      ],
    });
  });

  test("applies one upgrade and reports rebuild", async () => {
    const result = await provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, allowWrite: true }));
    expect(result).toMatchObject({
      id: FIXTURE_UPGRADE_ID,
      changed: true,
      dryRun: false,
      rebuild: true,
      file: join(root, ".lando.yml"),
      services: ["cli", "web"],
    });
  });

  test("re-applying a registered upgrade is a no-op", async () => {
    await provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, allowWrite: true }));
    const again = await provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, allowWrite: true }));
    expect(again).toMatchObject({ id: FIXTURE_UPGRADE_ID, changed: false });
  });

  test("refuses writes without allowWrite", async () => {
    await expect(provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID }))).rejects.toBeInstanceOf(
      ConfigUpgradeWriteDeniedError,
    );
  });

  test("unknown ids fail closed", async () => {
    await expect(
      provide(appConfigUpgrade({ cwd: root, id: "missing.upgrade", allowWrite: true })),
    ).rejects.toBeInstanceOf(ConfigUpgradeNotFoundError);
  });

  test("conflicting upgrades cannot be applied", async () => {
    await expect(
      provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, allowWrite: true }), [
        fixtureUpgrade,
        fixtureUpgradeConflict,
      ]),
    ).rejects.toBeInstanceOf(ConfigUpgradeConflictError);
  });

  test("dismiss keeps the upgrade listed and still applyable", async () => {
    const dismissed = await provide(
      appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, dismiss: true, allowWrite: true }),
    );
    expect(dismissed).toEqual({ id: FIXTURE_UPGRADE_ID, dismissed: true });
    const listed = await provide(appConfigUpgrade({ cwd: root }));
    expect("upgrades" in listed && listed.upgrades[0]?.status).toBe("dismissed");
    const applied = await provide(appConfigUpgrade({ cwd: root, id: FIXTURE_UPGRADE_ID, allowWrite: true }));
    expect(applied).toMatchObject({ changed: true });
  });
});

describe("config upgrade receipts", () => {
  test("keeps shown and dismissed membership separate", async () => {
    await provide(
      Effect.gen(function* () {
        yield* markConfigUpgradeShown(root, [FIXTURE_UPGRADE_ID]);
        yield* dismissConfigUpgrade(root, FIXTURE_UPGRADE_ID);
        return yield* readConfigUpgradeReceipts(root);
      }),
    ).then((receipts) => {
      expect(receipts.shown).toEqual([FIXTURE_UPGRADE_ID]);
      expect(receipts.dismissed).toEqual([FIXTURE_UPGRADE_ID]);
    });
  });
});
