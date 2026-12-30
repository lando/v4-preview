import { describe, expect, test } from "bun:test";
import { LandofileRecipeProvenance, type LandofileShape } from "@lando/sdk/schema";
import { Schema } from "effect";
import { evaluateConfigUpgrades, pendingNoticeUpgrades } from "../../src/config-upgrade/evaluate.ts";
import { matchUpgradeServices } from "../../src/config-upgrade/match.ts";
import { formatConfigUpgradeNotice } from "../../src/config-upgrade/notice.ts";
import { yamlSnippetForServiceChanges } from "../../src/config-upgrade/snippet.ts";
import { EMPTY_CONFIG_UPGRADE_RECEIPTS } from "../../src/config-upgrade/state.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import {
  FIXTURE_UPGRADE_ID,
  fixtureUpgrade,
  fixtureUpgradeConflict,
  fixtureUpgradeDuplicate,
  fixtureUpgradePartial,
  fixtureUpgradePartialConflict,
} from "./fixture.ts";

const landofile = (document: object) => literalTestLandofile(document as LandofileShape).document;

const recipe = (id: string) =>
  Schema.decodeSync(LandofileRecipeProvenance)({
    id,
    version: "1.0.0",
    producer: {
      sourceKind: "bundled",
      packageName: "@lando/fixture-upgrade",
      recipeId: id,
      manifestVersion: "1.0.0",
      contentDigest: `sha256:${"a".repeat(64)}`,
    },
    options: {},
  });

describe("matchUpgradeServices", () => {
  test("matches stock PHP 8.3 services and skips custom images, other types, and present fields", () => {
    const document = landofile({
      name: "fixture",
      recipe: recipe("lamp"),
      services: {
        web: { type: "php:8.3" },
        cli: { type: "php:8.3" },
        custom: { type: "php:8.3", image: "php:8.3-cli" },
        newer: { type: "php:8.4" },
        node: { type: "node:20" },
        filled: { type: "php:8.3", environment: { LANDO_FIXTURE_UPGRADE: "1" } },
      },
    });

    expect(matchUpgradeServices(document, fixtureUpgrade).map(({ name }) => name)).toEqual(["cli", "web"]);
  });

  test("filters by recipe id when appliesTo.recipes is set", () => {
    const upgrade = {
      ...fixtureUpgrade,
      appliesTo: {
        serviceTypes: ["php"],
        versions: ["8.3"],
        recipes: ["lamp"],
        fields: { "environment.LANDO_FIXTURE_UPGRADE": { absent: true as const } },
        image: "stock" as const,
      },
    };
    expect(
      matchUpgradeServices(
        landofile({ name: "fixture", recipe: recipe("lamp"), services: { web: { type: "php:8.3" } } }),
        upgrade,
      ).map(({ name }) => name),
    ).toEqual(["web"]);
    expect(
      matchUpgradeServices(
        landofile({ name: "fixture", recipe: recipe("lemp"), services: { web: { type: "php:8.3" } } }),
        upgrade,
      ).map(({ name }) => name),
    ).toEqual([]);
  });
});

describe("evaluateConfigUpgrades", () => {
  const twoPhp = landofile({
    name: "fixture",
    services: {
      web: { type: "php:8.3" },
      cli: { type: "php:8.3" },
    },
  });

  test("lists pending upgrades sorted by id with the apply command", () => {
    const evaluated = evaluateConfigUpgrades(twoPhp, [fixtureUpgrade], EMPTY_CONFIG_UPGRADE_RECEIPTS);
    expect(evaluated.map(({ listing }) => listing)).toEqual([
      {
        id: FIXTURE_UPGRADE_ID,
        reason: fixtureUpgrade.reason,
        docsUrl: "https://example.invalid/fixture-upgrade",
        rebuild: true,
        services: ["cli", "web"],
        status: "pending",
        command: `lando app:config:upgrade ${FIXTURE_UPGRADE_ID}`,
      },
    ]);
  });

  test("deduplicates identical path and value writes", () => {
    const evaluated = evaluateConfigUpgrades(
      twoPhp,
      [fixtureUpgradeDuplicate, fixtureUpgrade],
      EMPTY_CONFIG_UPGRADE_RECEIPTS,
    );
    expect(evaluated.map(({ listing }) => listing.id)).toEqual([FIXTURE_UPGRADE_ID]);
  });

  test("keeps a later upgrade when only some of its changes are already covered", () => {
    const evaluated = evaluateConfigUpgrades(
      twoPhp,
      [fixtureUpgradePartial, fixtureUpgrade],
      EMPTY_CONFIG_UPGRADE_RECEIPTS,
    );
    expect(evaluated.map(({ listing }) => ({ id: listing.id, status: listing.status }))).toEqual([
      { id: FIXTURE_UPGRADE_ID, status: "pending" },
      { id: fixtureUpgradePartial.id, status: "pending" },
    ]);
  });

  test("marks overlapping entries conflicting when any change disagrees, even if another matches", () => {
    const evaluated = evaluateConfigUpgrades(
      twoPhp,
      [fixtureUpgradePartialConflict, fixtureUpgradePartial],
      EMPTY_CONFIG_UPGRADE_RECEIPTS,
    );
    expect(evaluated.map(({ listing }) => ({ id: listing.id, status: listing.status }))).toEqual([
      { id: fixtureUpgradePartial.id, status: "conflicting" },
      { id: fixtureUpgradePartialConflict.id, status: "conflicting" },
    ]);
  });

  test("marks two entries that target the same path with different values as conflicting", () => {
    const evaluated = evaluateConfigUpgrades(
      twoPhp,
      [fixtureUpgradeConflict, fixtureUpgrade],
      EMPTY_CONFIG_UPGRADE_RECEIPTS,
    );
    expect(evaluated.map(({ listing }) => ({ id: listing.id, status: listing.status }))).toEqual([
      { id: FIXTURE_UPGRADE_ID, status: "conflicting" },
      { id: fixtureUpgradeConflict.id, status: "conflicting" },
    ]);
  });

  test("keeps a dismissed upgrade in the listing", () => {
    const evaluated = evaluateConfigUpgrades(twoPhp, [fixtureUpgrade], {
      shown: [],
      dismissed: [FIXTURE_UPGRADE_ID],
    });
    expect(evaluated[0]?.listing.status).toBe("dismissed");
    expect(pendingNoticeUpgrades(evaluated, { shown: [], dismissed: [FIXTURE_UPGRADE_ID] })).toEqual([]);
  });

  test("omits a shown upgrade from the start notice without dropping it from the listing", () => {
    const evaluated = evaluateConfigUpgrades(twoPhp, [fixtureUpgrade], {
      shown: [FIXTURE_UPGRADE_ID],
      dismissed: [],
    });
    expect(evaluated[0]?.listing.status).toBe("pending");
    expect(pendingNoticeUpgrades(evaluated, { shown: [FIXTURE_UPGRADE_ID], dismissed: [] })).toEqual([]);
  });
});

test("formatConfigUpgradeNotice names each upgrade, the apply command, and how to dismiss it", () => {
  const text = formatConfigUpgradeNotice([
    {
      id: FIXTURE_UPGRADE_ID,
      reason: fixtureUpgrade.reason,
      rebuild: true,
      services: ["web"],
      status: "pending",
      command: `lando app:config:upgrade ${FIXTURE_UPGRADE_ID}`,
    },
  ]);
  expect(text).toContain(FIXTURE_UPGRADE_ID);
  expect(text).toContain(fixtureUpgrade.reason);
  expect(text).toContain(`lando app:config:upgrade ${FIXTURE_UPGRADE_ID}`);
  expect(text).toContain("lando app:config:upgrade <id> --dismiss");
});

test("yamlSnippetForServiceChanges emits a services overlay of the changed keys", () => {
  expect(
    yamlSnippetForServiceChanges([
      { name: "web", changes: [{ path: "environment.LANDO_FIXTURE_UPGRADE", value: "1" }] },
      { name: "cli", changes: [{ path: "environment.LANDO_FIXTURE_UPGRADE", value: "1" }] },
    ]),
  ).toBe(
    [
      "services:",
      "  web:",
      "    environment:",
      '      LANDO_FIXTURE_UPGRADE: "1"',
      "  cli:",
      "    environment:",
      '      LANDO_FIXTURE_UPGRADE: "1"',
    ].join("\n"),
  );
});

test("yamlSnippetForServiceChanges renders unset as a remove instruction and append as a list entry", () => {
  expect(
    yamlSnippetForServiceChanges([
      {
        name: "web",
        changes: [
          { path: "environment.GONE", op: "unset" },
          { path: "volumes", op: "append", value: "data:/data" },
        ],
      },
    ]),
  ).toBe(
    [
      "Remove services.web.environment.GONE",
      "services:",
      "  web:",
      "    volumes:",
      '      - "data:/data"',
    ].join("\n"),
  );
  expect(
    yamlSnippetForServiceChanges([{ name: "web", changes: [{ path: "environment.GONE", op: "unset" }] }]),
  ).toBe("Remove services.web.environment.GONE");
  expect(
    yamlSnippetForServiceChanges([{ name: "web", changes: [{ path: "environment.GONE" }] }]),
  ).not.toContain("undefined");
});
