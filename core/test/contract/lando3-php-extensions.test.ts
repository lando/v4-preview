import { expect, test } from "bun:test";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { convert } from "./lando3-php-extension-fixture.ts";

test("reports the final PHP version once at the winning type and preserves Composer notes", async () => {
  const { extensionNotes, diagnostics, outputs } = await convert(
    "services:\n  worker:\n    type: php:8.3\n    build_as_root: [echo ready]\n",
    "services:\n  worker:\n    type: php:8.6.0\n    composer_version: '2.7'\n",
  );
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["services", "worker", "type"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 3 }) }),
      compatibility: {
        _tag: "PhpExtensions",
        service: "worker",
        phpVersion: "8.6",
        configured: [],
        missing: [
          "apcu",
          "bz2",
          "calendar",
          "exif",
          "gettext",
          "imagick",
          "ldap",
          "memcached",
          "redis",
          "soap",
        ],
        uncertain: [],
        unavailable: ["oauth"],
      },
    }),
  ]);
  expect(
    diagnostics.filter(
      ({ kind, sourceId, keyPath }) =>
        kind === "needs-review" &&
        sourceId === "app:.lando.local.yml" &&
        keyPath.join(".") === "services.worker.type",
    ),
  ).toHaveLength(2);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", keyPath: ["services", "worker", "composer_version"] }),
  );
  for (const { fragment } of outputs) expect(fragment).not.toHaveProperty("services.worker.extensions");
});

test("locates a repeated legacy PHP option at the higher authored key without duplicating the review", async () => {
  const { extensionNotes } = await convert("recipe: lamp\nconfig: {php: '8.4'}\n", "config: {php: '8.4'}\n");
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["config", "php"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 1, column: 10 }) }),
    }),
  ]);
});

test.each([
  ["8.6", undefined, true, false],
  ["8.6", "php:{{  recipe.php  }}", true, true],
  ["8.3", undefined, false, false],
  ["8.6", "php:8.6", false, true],
  ["8.6", 'php:{{ eq(recipe.php, "8.6") ? "8.6" : "8.6" }}', false, true],
] as const)(
  "locates a PHP recipe option change to %s with established override %s",
  async (php, type, notes, shadowed) => {
    const lamp = await convert("recipe: lamp\nconfig: {php: '8.3'}\n");
    const canonical = lamp.outputs[0]?.fragment;
    if (!isPlainRecord(canonical)) throw new Error("Expected the converted LAMP fragment");
    expect(canonical).toHaveProperty("services.appserver.type");
    const fragment =
      type === undefined ? canonical : mergeLandofiles([canonical, { services: { appserver: { type } } }]);
    const { diagnostics, extensionNotes, outputs } = await convert("", `config: {php: '${php}'}\n`, [
      { layerId: "canonical", fragment },
    ]);
    expect(outputs[0]?.fragment).toEqual(php === "8.3" ? {} : { recipe: { options: { php } } });
    expect(extensionNotes).toEqual(
      notes
        ? [
            expect.objectContaining({
              sourceId: "app:.lando.local.yml",
              keyPath: ["config", "php"],
              span: expect.objectContaining({ start: expect.objectContaining({ line: 1 }) }),
              compatibility: expect.objectContaining({ service: "appserver", phpVersion: "8.6" }),
            }),
          ]
        : [],
    );
    const phpReviews = diagnostics.filter(
      ({ kind, keyPath }) => kind === "needs-review" && keyPath.join(".") === "config.php",
    );
    expect(phpReviews.filter(({ compatibility }) => compatibility === undefined)).toEqual(
      shadowed ? [expect.objectContaining({ keyPath: ["config", "php"] })] : [],
    );
  },
);

test.each([
  ["a shadowed type", "8.1", { type: "php:8.4" }, true],
  ["a type that would change the same base type", "8.3", { type: "php:8.4" }, true],
  ["a reset that would remove the same base type", "8.3", { _tag: "LandofileReset" }, true],
  ["a shadowed reset", "8.1", { _tag: "LandofileReset" }, true],
  ["a custom image", "8.1", { image: "custom:1" }, false],
  ["a canonical stock image alias", "8.1", { image: "docker.io/library/php:8.3-apache-bookworm" }, true],
  ["a build context", "8.1", { build: { dockerfile: "Dockerfile" } }, false],
  ["a conditional SOAP extension", "8.1", { extensions: ["soap"] }, true],
  ["an already loaded extension", "8.1", { extensions: ["ctype"] }, true],
  ["a clone", "8.1", { from: "parent", command: "php worker.php" }, false],
  ["an additive command", "8.1", { command: "php worker.php" }, true],
] as const)(
  "reviews only a definitive stock PHP runtime when an undecided variant supplies %s",
  async (_, establishedType, variant, notes) => {
    const { extensionNotes, outputs } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
      {
        layerId: "canonical",
        fragment: {
          services: { web: { type: `php:${establishedType}` }, parent: { type: "php:8.3" } },
          variants: [
            {
              when: '{{ eq(env.CUSTOM, "yes") }}',
              config: { services: { web: variant } },
            },
          ],
        },
      },
    ]);
    expect(outputs[0]?.fragment).toHaveProperty("services.web.type", "php:8.3");
    expect(extensionNotes).toEqual(
      notes
        ? [
            expect.objectContaining({
              keyPath: ["services", "web", "type"],
              compatibility: expect.objectContaining({ service: "web", phpVersion: "8.3" }),
            }),
          ]
        : [],
    );
    if ("extensions" in variant && variant.extensions?.some((name) => name === "soap")) {
      const finding = extensionNotes[0]?.compatibility;
      expect(finding?.missing).toContain("ldap");
      expect(finding?.missing).not.toContain("soap");
      expect(finding?.uncertain).toEqual(["soap"]);
    }
  },
);

test("reports unavailable OAuth without suggesting additions when the stock PHP service already selects the rest", async () => {
  const { extensionNotes } = await convert("", "services: {worker: {type: 'php:8.3'}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: {
          worker: {
            type: "php:8.4",
            extensions: "apcu bz2 calendar exif gettext imagick imap ldap memcached redis soap".split(" "),
          },
        },
      },
    },
  ]);
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      keyPath: ["services", "worker", "type"],
      compatibility: {
        _tag: "PhpExtensions",
        service: "worker",
        phpVersion: "8.3",
        configured: [
          "apcu",
          "bz2",
          "calendar",
          "exif",
          "gettext",
          "imagick",
          "imap",
          "ldap",
          "memcached",
          "redis",
          "soap",
        ],
        missing: [],
        uncertain: [],
        unavailable: ["oauth"],
      },
    }),
  ]);
});

test.each([
  ["custom image", "overrides: {image: custom:1}"],
  ["build with a defaulted context", "overrides: {build: {dockerfile: Dockerfile}}"],
  ["build with a shorthand context", "overrides: {build: .}"],
  ["changed type", "type: node:24"],
])("does not report the earlier stock PHP when a higher layer selects %s", async (_, override) => {
  const { extensionNotes } = await convert(
    "services:\n  worker:\n    type: php:8.3\n",
    `services:\n  worker:\n    ${override}\n`,
  );
  expect(extensionNotes).toEqual([]);
});

test("an explicit PHP type using the stock image alias owns the review instead of the recipe option", async () => {
  const { extensionNotes } = await convert(
    "recipe: lamp\nconfig: {php: '8.6'}\nservices:\n  appserver:\n    type: php:8.3\n    overrides: {image: 'docker.io/library/php:8.3-apache-bookworm'}\n",
  );
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      keyPath: ["services", "appserver", "type"],
      compatibility: expect.objectContaining({ service: "appserver", phpVersion: "8.3" }),
    }),
  ]);
});

test("a disabled legacy override reveals recipe PHP but a removed standalone PHP does not survive", async () => {
  const { extensionNotes } = await convert(
    "recipe: lamp\nservices:\n  worker: {type: php:8.3}\n  appserver: {type: php:8.3}\n",
    "services: {worker: false, appserver: false}\n",
  );
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      keyPath: ["recipe"],
      compatibility: expect.objectContaining({ service: "appserver", phpVersion: "8.1" }),
    }),
  ]);
});

test("reviews the shipped PHP actually selected for an unshipped authored type", async () => {
  const { diagnostics, extensionNotes } = await convert(
    "recipe: lamp\n",
    "services:\n  appserver: {type: php:5.6}\n",
  );
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      keyPath: ["services", "appserver", "type"],
      compatibility: expect.objectContaining({ service: "appserver", phpVersion: "8.1" }),
    }),
  ]);
});
