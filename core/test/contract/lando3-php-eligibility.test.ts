import { expect, test } from "bun:test";
import { convert } from "./lando3-php-extension-fixture.ts";

for (const recipe of ["drupal7", "drupal9", "drupal10"]) {
  test.each([
    ["inherited", "", "8.1", ["recipe"], { line: 2, column: 1 }],
    ["explicit", "config:\n  php: '8.3'\n", "8.3", ["config", "php"], { line: 4, column: 3 }],
  ] as const)(
    `reviews ${recipe}'s %s stock PHP without adding extensions`,
    async (_, config, php, keyPath, start) => {
      const { extensionNotes, outputs } = await convert(`recipe: ${recipe}\n${config}`);
      expect(outputs[0]?.fragment).toMatchObject({
        recipe: { id: "lamp", options: { php } },
        services: { appserver: { type: "php:{{ recipe.php }}" } },
      });
      expect(outputs[0]?.fragment).not.toHaveProperty("services.appserver.extensions");
      expect(extensionNotes).toEqual([
        expect.objectContaining({
          sourceId: "app:.lando.yml",
          keyPath,
          span: expect.objectContaining({ start: expect.objectContaining(start) }),
          compatibility: expect.objectContaining({
            service: "appserver",
            phpVersion: php,
            configured: [],
            missing: expect.arrayContaining(["soap"]),
          }),
        }),
      ]);
    },
  );
}

test.each([
  ["image", "image: custom/php:8.3", "custom/php:8.3"],
  ["build.context", "build: {context: ./php}", "./php"],
])("does not review stock PHP for a Drupal LAMP app with its own %s", async (field, override, value) => {
  const { outputs, extensionNotes } = await convert(
    `recipe: drupal10\nconfig: {php: '8.3'}\nservices: {appserver: {overrides: {${override}}}}\n`,
  );
  expect(outputs[0]?.fragment).toHaveProperty(`services.appserver.${field}`, value);
  expect(outputs[0]?.fragment).not.toHaveProperty("services.appserver.extensions");
  expect(extensionNotes).toEqual([]);
});

test("locates a PHP extension review on the legacy alias that selected a stock PHP type", async () => {
  const { outputs, extensionNotes } = await convert("services:\n  web: {type: 'lamp-php:8.3', via: cli}\n");
  expect(outputs[0]?.fragment).toHaveProperty("services.web.type", "php:8.3");
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.yml",
      keyPath: ["services", "web", "type"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 3 }) }),
      compatibility: expect.objectContaining({
        _tag: "PhpExtensions",
        service: "web",
        phpVersion: "8.3",
        configured: [],
        missing: expect.arrayContaining(["soap"]),
        uncertain: [],
        appendSelector: "services.web.extensions[+]",
      }),
    }),
  ]);
});

test.each([
  ["an opaque Landofile", ["./runtime.yml"], false],
  [
    "an opaque Compose fragment",
    [{ kind: "compose", source: "./runtime.yml", when: '{{ eq(env.RUNTIME, "yes") }}' }],
    false,
  ],
  ["an opaque tooling fragment", [{ kind: "tooling", source: "./tasks.yml", namespace: "tasks" }], true],
  ["an overridden include list", { _tag: "LandofileOverride", value: ["./runtime.yml"] }, false],
  ["a disabled Landofile", [{ kind: "landofile", source: "./runtime.yml", when: false }], true],
] as const)(
  "only advises on known stock PHP when an established layer includes %s",
  async (_, includes, review) => {
    const { outputs, extensionNotes } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
      { layerId: "canonical", fragment: { includes } },
    ]);
    expect(outputs[0]?.fragment).toHaveProperty("services.web.type", "php:8.3");
    expect(extensionNotes).toEqual(
      review ? [expect.objectContaining({ keyPath: ["services", "web", "type"] })] : [],
    );
  },
);

test.each([
  [
    "the whole services map",
    { _tag: "LandofileOverride", value: { web: { type: "php:8.1" } } },
    ["web", "worker"],
  ],
  ["one service", { web: { _tag: "LandofileOverride", value: { type: "php:8.1" } } }, ["web"]],
  ["only an image field", { web: { type: "php:8.1", image: { _tag: "LandofileReset" } } }, []],
  ["neither service", { web: { type: "php:8.1" } }, []],
] as const)("bounds opaque runtime includes when overriding %s", async (_, services, expected) => {
  const { outputs, extensionNotes } = await convert(
    "",
    "services: {web: {type: 'php:8.3', via: cli}, worker: {type: 'php:8.3', via: cli}}\n",
    [{ layerId: "canonical", fragment: { includes: ["./runtime.yml"], services } }],
  );
  expect(outputs[0]?.fragment).toHaveProperty("services.web.type", "php:8.3");
  expect(extensionNotes.map(({ keyPath }) => keyPath)).toEqual(
    expected.map((name) => ["services", name, "type"]),
  );
});

test.each([true, false])("an opaque runtime include precedes the service reset: %s", async (includeFirst) => {
  const include = { includes: ["./runtime.yml"] };
  const reset = { services: { web: { _tag: "LandofileReset" } } };
  const { extensionNotes } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
    { layerId: "base", fragment: includeFirst ? include : reset },
    { layerId: "canonical", fragment: includeFirst ? reset : include },
  ]);
  expect(extensionNotes.map(({ keyPath }) => keyPath)).toEqual(
    includeFirst ? [["services", "web", "type"]] : [],
  );
});

test("does not review inherited PHP when a local legacy layer repeats the same recipe", async () => {
  const { outputs } = await convert("recipe: lamp\nconfig: {php: '8.3'}\n");
  const converted = await convert("", "recipe: lamp\n", [
    { layerId: "canonical", fragment: outputs[0]?.fragment },
  ]);
  expect(converted.outputs[0]?.fragment).toEqual({});
  expect(converted.extensionNotes).toEqual([]);
});

test.each([
  ["literal name arms", ["redis", '{{ eq(default(env.PHP_EXTRA, "soap"), "soap") ? "soap" : "bz2" }}'], true],
  ["literal list arms", '{{ eq(env.PHP_EXTRA, "soap") ? ["soap", "redis"] : ["bz2", "redis"] }}', true],
  ["an open name", ["redis", "{{ env.PHP_EXTRA }}"], false],
  ["an open name with a fallback", ["redis", '{{ default(env.PHP_EXTRA, "soap") }}'], false],
] as const)("keeps the stock PHP review when a variant selects %s", async (_, extensions, bounded) => {
  const { extensionNotes } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: { web: { type: "php:8.1", extensions: ["redis"] } },
        variants: [{ when: '{{ eq(env.CUSTOM, "yes") }}', config: { services: { web: { extensions } } } }],
      },
    },
  ]);
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      keyPath: ["services", "web", "type"],
      compatibility: expect.objectContaining({ service: "web", phpVersion: "8.3" }),
    }),
  ]);
  const finding = extensionNotes[0]?.compatibility;
  expect(finding?.appendSelector).toBeUndefined();
  expect(finding?.configured).toEqual(["redis"]);
  if (bounded) {
    expect(finding?.missing).toContain("ldap");
    expect(finding?.uncertain).toEqual(["bz2", "soap"]);
  } else {
    expect(finding?.missing).toEqual([]);
    expect(finding?.uncertain).toEqual(expect.arrayContaining(["bz2", "ldap", "soap"]));
  }
});

test("limits variant replay without suppressing a separate service's findings", async () => {
  const { extensionNotes } = await convert(
    "",
    "services: {web: {type: 'php:8.3', via: cli}, worker: {type: 'php:8.3', via: cli}}\n",
    [
      {
        layerId: "canonical",
        fragment: {
          services: { web: { type: "php:8.1", extensions: ["redis"] } },
          variants: Array.from({ length: 32 }, (_, i) => ({
            when: `{{ eq(env.EXTRA, "${i}") }}`,
            config: { services: { web: { extensions: ["soap"] } } },
          })),
        },
      },
    ],
  );
  const [web, worker] = extensionNotes.map(({ compatibility }) => compatibility);
  expect(web).toMatchObject({
    service: "web",
    configured: [],
    missing: [],
    uncertain: [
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
    unavailable: ["oauth"],
  });
  expect(worker).toMatchObject({
    service: "worker",
    missing: expect.arrayContaining(["soap"]),
    uncertain: [],
  });
});

test("moves an otherwise configured name to uncertain when a variant replaces the list", async () => {
  const { extensionNotes } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: { web: { type: "php:8.1", extensions: ["redis"] } },
        variants: [
          {
            when: '{{ eq(env.EXTRA, "soap") }}',
            config: { services: { web: { extensions: { _tag: "LandofileOverride", value: ["soap"] } } } },
          },
        ],
      },
    },
  ]);
  expect(extensionNotes.map(({ compatibility }) => compatibility)).toEqual([
    expect.objectContaining({
      service: "web",
      configured: [],
      missing: expect.arrayContaining(["ldap"]),
      uncertain: ["redis", "soap"],
    }),
  ]);
  expect(extensionNotes[0]?.compatibility.appendSelector).toBeUndefined();
});

test("offers an append path to a recipe app, whose variants add to the list", async () => {
  const { extensionNotes, outputs } = await convert("recipe: laravel\nconfig: {php: '8.3', cache: redis}\n");
  expect(outputs[0]?.fragment).toHaveProperty("variants");
  expect(extensionNotes.map(({ compatibility }) => compatibility)).toEqual([
    expect.objectContaining({
      service: "appserver",
      configured: ["redis"],
      appendSelector: "services.appserver.extensions[+]",
    }),
  ]);
});

test("does not give a bare append path for a service with a dotted name", async () => {
  const { extensionNotes } = await convert("services: {web.app: {type: 'php:8.3', via: cli}}\n");
  expect(extensionNotes.map(({ compatibility }) => compatibility)).toEqual([
    expect.objectContaining({ service: "web.app", missing: expect.arrayContaining(["soap"]) }),
  ]);
  expect(extensionNotes[0]?.compatibility.appendSelector).toBeUndefined();
});
