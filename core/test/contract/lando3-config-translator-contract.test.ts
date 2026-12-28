import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { withScenarioContext } from "@lando/core/testing";
import { makePluginCapabilityIndex } from "@lando/engine/plugins/module-set";
import * as lando3 from "@lando/lando3";
import { parseLandofile } from "@lando/landofile/parser";
import { evaluateTemplateEither, parseLandofileValueEither } from "@lando/sdk/expressions";
import { decodeLandofileSourceValue, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import {
  ConfigTranslateDetectInput,
  ConfigTranslateInput,
  LANDOFILE_EDITOR_SCHEMA_URL,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  type LandofileLayer,
  PluginManifest,
} from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { type ConfigTranslatorContractHarness, runConfigTranslatorContractSuite } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";

const digest = (text: string): string =>
  `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;

const document = (sourceId: string, path: string, text: string) => ({
  sourceId,
  layerId: "canonical",
  path,
  mediaType: "application/yaml",
  contentDigest: digest(text),
  bytes: Buffer.from(text, "utf8").toString("base64"),
});

/** Name only: every other section still reports `unsupported`, which would block a write. */
const NAME_ONLY = "name: Contract App\n";

const LANDO3_APP = ["name: legacy-app", "recipe: drupal10", "config:", "  php: '8.3'", ""].join("\n");

const LANDO4_APP = ["lando: ^4", "name: modern-app", "services:", "  web:", "    type: 'php:8.4'", ""].join(
  "\n",
);

const translateInput = Schema.decodeUnknownSync(ConfigTranslateInput)({
  _tag: "landofile-document-set",
  documents: [document("app:.lando.yml", ".lando.yml", NAME_ONLY)],
  mode: "full",
  selectedSourceIds: ["app:.lando.yml"],
  currentLowerV4Fragments: [],
  writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
});

const detectInput = Schema.decodeUnknownSync(ConfigTranslateDetectInput)({
  documents: [document("legacy:.lando.yml", ".lando.yml", LANDO3_APP)],
});

const nonMatchingDetectInput = Schema.decodeUnknownSync(ConfigTranslateDetectInput)({
  documents: [document("modern:.lando.yml", ".lando.yml", LANDO4_APP)],
});

/** Resolve the translator exactly as the plugin graph does, through the lazy loader. */
const loadBundledTranslator = async (): Promise<ConfigTranslatorShape> => {
  const loader = lando3
    .makeLando3Plugin(() => loadLando3TranslatorPorts(serviceTypeFacts))
    .configTranslators?.get(lando3.LANDO3_TRANSLATOR_ID);
  if (loader === undefined) throw new Error("@lando/lando3 must contribute the lando3 translator.");
  return await loader();
};

const convertRecipeEffect = (recipe: string, config = "") =>
  Effect.promise(loadBundledTranslator).pipe(
    Effect.flatMap((translator) =>
      translator.translate(
        Schema.decodeUnknownSync(ConfigTranslateInput)({
          ...translateInput,
          documents: [
            document("app:.lando.yml", ".lando.yml", `name: legacy-app\nrecipe: ${recipe}\n${config}`),
          ],
        }),
      ),
    ),
  );
const convertRecipe = (recipe: string, config = "") => Effect.runPromise(convertRecipeEffect(recipe, config));

/** The settings a converted app loads with its own options. */
const loadedSettings = (fragment: unknown) => {
  const native = decodeLandofileSourceValue(fragment);
  if (!isPlainRecord(native)) throw new Error("Expected a converted fragment.");
  return Result.getOrThrow(mergeRecipeLayers([native]));
};

/** The type each service of a converted app runs, with the recipe's options filled in. */
const serviceTypes = (fragment: unknown): Readonly<Record<string, string>> => {
  const { recipe, services } = loadedSettings(fragment);
  const options = isPlainRecord(recipe) && isPlainRecord(recipe.options) ? recipe.options : {};
  return Object.fromEntries(
    Object.entries(isPlainRecord(services) ? services : {}).map(([name, service]) => [
      name,
      String(isPlainRecord(service) ? service.type : undefined).replace(
        /\{\{ recipe\.(\w+) \}\}/u,
        (_text, option: string) => String(options[option]),
      ),
    ]),
  );
};

/** A converted app whose author replaced the recipe's variants with the settings they selected. */
const convertWithoutVariants = async (recipe: string, config = "") =>
  loadedSettings((await convertRecipe(recipe, config)).outputs[0]?.fragment);

const initDrupal = (scenarioId: string) =>
  Effect.runPromise(
    withScenarioContext({ guideId: "convert-from-lando-3", scenarioId }, (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe drupal --name=variant-contract --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const file = join(context.testDir, ".lando.yml");
        const content = yield* Effect.promise(() => Bun.file(file).text());
        return yield* parseLandofile({ file, content, cwd: context.testDir });
      }),
    ),
  );

const initFragment = (native: unknown) =>
  Schema.encodeSync(LandofileAuthoringFragment)(
    Schema.decodeUnknownSync(LandofileAuthoringFragmentNative)(native),
  );

test("uses options changed by the conversion to find tooling in init variants", async () => {
  const fragment = initFragment(await initDrupal("variant-option-contract"));
  const result = await convertOverlay("config: {testing: true}\nevents:\n  post-phpunit: [echo done]\n", [
    { layerId: "canonical", fragment },
  ]);
  const local = result.outputs[0]?.fragment;
  expect(local).toHaveProperty("recipe.options", { testing: true });
  expect(local).toHaveProperty("variants", [
    { when: "{{ recipe.testing }}", config: { events: { "post-phpunit": [{ cmd: "echo done" }] } } },
  ]);
  expect(local).not.toHaveProperty("events");
  expect(local).not.toHaveProperty("tooling");
  // The event runs a command in the PHP service, which finds the project's own by name.
  expect(local).toHaveProperty("services", { appserver: { environment: { PATH: expect.any(String) } } });
});

test("counts tooling in a variant that needs environment input", async () => {
  const native = await initDrupal("variant-environment-contract");
  if (!isPlainRecord(native) || !Array.isArray(native.variants))
    throw new Error("Expected live init variants.");
  const fragment = initFragment({
    ...native,
    variants: [
      ...native.variants,
      {
        when: '{{ eq(env.ENABLE_PERSONAL_TOOL, "yes") }}',
        config: { tooling: { personal: { service: "appserver", cmd: "echo ok" } } },
      },
    ],
  });
  const result = await convertOverlay(
    "events:\n  post-personal: [echo done]\n  post-phpunit: [echo test]\n",
    [{ layerId: "canonical", fragment }],
  );
  expect(result.outputs[0]?.fragment).toEqual({
    services: { appserver: { environment: { PATH: expect.any(String) } } },
    variants: [
      {
        when: '{{ eq(env.ENABLE_PERSONAL_TOOL, "yes") }}',
        config: { events: { "post-personal": [{ cmd: "echo done" }] } },
      },
    ],
  });
});

test("refuses a recipe switch at the authored key when init variants are live", async () => {
  const fragment = initFragment(await initDrupal("variant-switch-contract"));
  await expect(
    convertOverlay("recipe: wordpress\n", [{ layerId: "canonical", fragment }]),
  ).rejects.toMatchObject({
    _tag: "ConfigTranslateError",
    diagnostics: [
      expect.objectContaining({
        sourceId: "app:.lando.local.yml",
        keyPath: ["recipe"],
        span: expect.any(Object),
      }),
    ],
  });
});

test.each([
  ["laravel", "postgres:19"],
  ["symfony", "mariadb:11.8"],
  ["lamp", "mysql:8.4"],
  ["joomla", "mysql:9.7"],
  ["backdrop", "mariadb:10.11"],
])("converts %s with the shipped database %s", async (recipe, database) => {
  const result = await convertRecipe(recipe, `config: {database: "${database}"}\n`);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.database", database);
});

test.each([
  ["laravel", "redis", true, ["needs-review", "rewritten"]],
  ["symfony", "redis:6", true, ["needs-review", "rewritten"]],
  ["laravel", "none", false, ["dropped"]],
  ["symfony", "false", false, ["dropped"]],
  ["laravel", "memcached:1.5.12", false, ["rewritten", "rewritten"]],
])("converts %p cache %p to redis %p with %p notes", async (recipe, cache, redis, kinds) => {
  const result = await convertRecipe(recipe, `config: {cache: "${cache}"}\n`);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.redis", redis);
  expect(
    result.diagnostics
      .filter(({ keyPath }) => keyPath?.join(".") === "config.cache")
      .map(({ kind }) => String(kind))
      .toSorted(),
  ).toEqual(kinds.toSorted());
});

for (const recipe of ["wordpress", "lemp"]) {
  test.each(["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"])(
    `preserves PHP %s when converting ${recipe}`,
    async (php) => {
      const result = await convertRecipe(recipe, `config: {php: "${php}"}\n`);
      expect(result.outputs[0]?.fragment).toHaveProperty("recipe.options.php", php);
    },
  );

  test(`disables Composer and its generated tasks in ${recipe} without adding a recipe option`, async () => {
    const result = await convertRecipe(recipe, "config: {composer_version: false}\n");
    const fragment = result.outputs[0]?.fragment;
    expect(fragment).toHaveProperty("services.appserver.composer", false);
    expect(fragment).not.toHaveProperty("recipe.options.composer");
    expect(fragment).not.toHaveProperty("tooling.composer");
    expect(fragment).not.toHaveProperty("tooling.create-project");
    expect(fragment).toHaveProperty(recipe === "wordpress" ? "tooling.wp" : "tooling.php");
  });
}

test.each([
  ["wordpress", ""],
  ["lemp", "config: {composer_version: false}\n"],
  ["lamp", ""],
])("removes generated Composer tasks in %s when appserver disables Composer", async (recipe, config) => {
  const result = await convertRecipe(
    recipe,
    `${config}services: {appserver: {type: "php:8.4", composer_version: false}}\n`,
  );
  const fragment = result.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.appserver.composer", false);
  expect(fragment).not.toHaveProperty("tooling.composer");
  expect(fragment).not.toHaveProperty("tooling.create-project");
});

test.each([
  ["wordpress", "2"],
  ["lemp", "2-latest"],
])("reports no write when %s already uses Composer %s", async (recipe, requested) => {
  const result = await convertRecipe(recipe, `config: {composer_version: ${requested}}\n`);
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.appserver.composer");
  const diagnostic = result.diagnostics.find(
    ({ keyPath }) => keyPath.join(".") === "config.composer_version",
  );
  expect(diagnostic?.kind).toBe("rewritten");
  expect(diagnostic?.message).not.toContain("services.appserver.composer.version");
  expect(diagnostic?.message).toMatch(/already.*Composer 2/);
});

/** The file a Lando 4 fragment comes from, as Lando writes it. */
const lando4Text = (fragment: unknown): string =>
  `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n${Result.getOrThrow(emitConverted(fragment))}`;

const convertOverlay = async (
  config: string,
  layers: readonly { readonly layerId: LandofileLayer; readonly fragment: unknown }[],
) => {
  const translator = await loadBundledTranslator();
  const main = layers.find(({ layerId }) => layerId === "canonical")?.fragment ?? { name: "legacy-app" };
  return Effect.runPromise(
    translator.translate(
      Schema.decodeUnknownSync(ConfigTranslateInput)({
        ...translateInput,
        documents: [
          document("app:.lando.yml", ".lando.yml", lando4Text(main)),
          {
            ...document("app:.lando.local.yml", ".lando.local.yml", config),
            layerId: "local",
          },
        ],
        mode: "single-layer",
        selectedSourceIds: ["app:.lando.local.yml"],
        writableLayerIds: ["local"],
        currentLowerV4Fragments: layers,
      }),
    ),
  );
};

const personalCondition = '{{ eq(env.ENABLE_PERSONAL_TOOL, "yes") }}';
test.each([
  ["config: {via: nginx}\n", personalCondition, { services: { edge: { type: "nginx" } } }],
  ["config: {via: nginx}\n", "{{ recipe.testing }}", { services: { edge: { type: "nginx" } } }],
  [
    "config: {via: nginx}\n",
    '{{ eq(recipe.webserver, "nginx") }}',
    { services: { edge: { type: "nginx" } } },
  ],
  ["recipe: wordpress\n", personalCondition, { recipe: { id: "wordpress" } }],
] as const)(
  "static Drupal converts %j the same beside the user's own variant for %s",
  async (overlay, when, expected) => {
    const fragment = await convertWithoutVariants("drupal");
    const personal = {
      when,
      config: { tooling: { personal: { service: "appserver", cmd: "echo ok", description: "nginx" } } },
    };
    const baseline = await convertOverlay(overlay, [{ layerId: "canonical", fragment }]);
    const customized = await convertOverlay(overlay, [
      { layerId: "canonical", fragment: { ...fragment, variants: [personal] } },
    ]);
    expect(baseline.outputs[0]?.fragment).toMatchObject(expected);
    expect(customized.outputs[0]?.fragment).toEqual(baseline.outputs[0]?.fragment);
  },
);

test("refuses to switch recipes when an edited init variant still shares a generated leaf", async () => {
  const native = await initDrupal("variant-switch-edited");
  if (!isPlainRecord(native)) throw new Error("Expected init output.");
  await expect(
    convertOverlay("recipe: wordpress\n", [
      {
        layerId: "canonical",
        fragment: initFragment({
          ...native,
          variants: [
            {
              when: '{{ eq(recipe.webserver, "nginx") }}',
              config: { services: { edge: { type: "nginx", webroot: "custom" } } },
            },
          ],
        }),
      },
    ]),
  ).rejects.toMatchObject({
    _tag: "ConfigTranslateError",
    diagnostics: [expect.objectContaining({ sourceId: "app:.lando.local.yml", keyPath: ["recipe"] })],
  });
});

test("changes only the webserver option when an init app no longer has its cron variant", async () => {
  const native = await initDrupal("variant-missing-cron");
  if (!isPlainRecord(native) || !Array.isArray(native.variants)) throw new Error("Expected init variants.");
  const variants = native.variants.filter(
    (entry: unknown) => !isPlainRecord(entry) || entry.when !== "{{ recipe.cron }}",
  );
  expect(variants).toHaveLength(native.variants.length - 1);
  const result = await convertOverlay("config: {via: nginx}\n", [
    { layerId: "canonical", fragment: initFragment({ ...native, variants }) },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ recipe: { options: { webserver: "nginx" } } });
});

test.each([
  { when: "{{ recipe.testing }}", config: { tooling: { personal: { cmd: "echo ok" } } } },
  {
    when: '{{ and(recipe.testing, eq(env.X, "1")) }}',
    config: { tooling: { personal: { cmd: "echo ok" } } },
  },
  { when: personalCondition, config: { tooling: { personal: { cmd: "echo {{ recipe.testing }}" } } } },
])("keeps a switched recipe's old option when only a personal variant reads it: $when", async (variant) => {
  const fragment = (await convertRecipe("drupal")).outputs[0]?.fragment;
  if (!isPlainRecord(fragment)) throw new Error("Expected a converted Drupal fragment.");
  expect(fragment).toHaveProperty("recipe.options.testing", false);
  const result = await convertOverlay("recipe: wordpress\n", [
    { layerId: "canonical", fragment: { ...fragment, variants: [variant] } },
  ]);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.id", "wordpress");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("recipe.options.testing");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["recipe"],
      message: expect.stringMatching(/recipe\.options\.testing.*variants\[0\]\./),
    }),
  );
});

test("keeps a switched recipe's old option when a lower file's variant reads it", async () => {
  const fragment = (await convertRecipe("drupal")).outputs[0]?.fragment;
  if (!isPlainRecord(fragment)) throw new Error("Expected a converted Drupal fragment.");
  const variant = (when: string) => ({ when, config: { tooling: { personal: { cmd: "echo ok" } } } });
  const result = await convertOverlay("recipe: wordpress\n", [
    { layerId: "base", fragment: { variants: [variant("{{ recipe.testing }}")] } },
    { layerId: "canonical", fragment: { ...fragment, variants: [variant(personalCondition)] } },
  ]);
  expect(result.outputs[0]?.fragment).toHaveProperty("recipe.id", "wordpress");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("recipe.options.testing");
});

test.each([
  { ports: [3310, 3310], published: ["3307:3310"] },
  { ports: [3310, 3311], published: undefined },
])("forwards to a port undecided variants set only when they agree: $ports", async ({ ports, published }) => {
  const result = await convertOverlay("services: {legacy: {portforward: 3307}}\n", [
    {
      layerId: "canonical",
      fragment: {
        name: "legacy-app",
        lando: "^4",
        variants: ports.map((port, index) => ({
          when: `{{ eq(env.LEGACY_DB, "${index}") }}`,
          config: { services: { legacy: { type: "mariadb", port } } },
        })),
      },
    },
  ]);
  const local = result.outputs[0]?.fragment;
  if (published === undefined) {
    expect(JSON.stringify(local)).not.toContain("ports");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped", keyPath: ["services", "legacy", "portforward"] }),
    );
  } else
    expect(local).toEqual({
      variants: ports.map((_port, index) => ({
        when: `{{ eq(env.LEGACY_DB, "${index}") }}`,
        config: { services: { legacy: { ports: published } } },
      })),
    });
});

test("an overlay lowers only authored settings on inherited services", async () => {
  const result = await convertOverlay(
    `services:
  cache: {mem: 256}
  varnish: {environment: {MODE: dev}}
  tomcat: {environment: {MODE: dev}}
  php: {environment: {MODE: dev}}
  database: {portforward: 3308}
`,
    [
      {
        layerId: "canonical",
        fragment: {
          services: {
            cache: { type: "memcached", port: 11212 },
            varnish: { type: "varnish", backend: "php" },
            tomcat: { type: "tomcat", webroot: "custom/ROOT" },
            php: { type: "php:8.4", via: "apache" },
            database: { type: "mariadb", home: false },
          },
        },
      },
    ],
  );
  expect(result.outputs[0]?.fragment).toEqual({
    services: {
      cache: { command: ["memcached", "-p", "11212", "-m", "256"] },
      varnish: { environment: { MODE: "dev" } },
      tomcat: { environment: { MODE: "dev" } },
      php: { environment: { MODE: "dev" } },
      database: { ports: ["3308:3306"] },
    },
  });
  expect(result.diagnostics.map(({ keyPath }) => keyPath)).toEqual([
    ["services", "cache", "mem"],
    ["services", "database", "portforward"],
  ]);
  expect(result.expectations).toEqual([]);
});

test("names the existing nginx frontend when an inherited PHP service gets a new vhosts file", async () => {
  const result = await convertOverlay("services: {web: {config: {vhosts: ./vhosts.conf}}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: {
          web: { type: "php:8.4", via: "fpm" },
          frontend: { type: "nginx", backend: "web", webroot: "public" },
        },
      },
    },
  ]);
  // Lando 4's nginx would not answer with it.
  expect(JSON.stringify(result.outputs[0]?.fragment)).not.toContain("vhosts.conf");
  expect(result.diagnostics).toEqual([
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "web", "config", "vhosts"],
      remediation: expect.stringContaining("Mount it on frontend at /etc/nginx/conf.d/default.conf"),
    }),
  ]);
});

test("a fresh recipe's service override keeps its first-conversion home intent over a non-recipe base", async () => {
  const override = "services: {appserver: {overrides: {image: example/php:custom}}}\n";
  const result = await convertOverlay(`recipe: drupal\n${override}`, [
    {
      layerId: "canonical",
      fragment: { services: { other: { type: "compose", image: "nginx:alpine" } } },
    },
  ]);
  const first = await convertRecipe("drupal", override);
  for (const { outputs } of [first, result])
    expect(outputs[0]?.fragment).toHaveProperty(
      "services.appserver",
      expect.objectContaining({ type: "php:{{ recipe.php }}", image: "example/php:custom" }),
    );
  expect(result.expectations).toContainEqual(
    expect.objectContaining({
      _tag: "PersistedHome",
      service: "appserver",
      keyPath: ["services", "appserver"],
      sourceId: "app:.lando.local.yml",
    }),
  );
});

const recipeFragment = async (config: string) => {
  const result = await convertRecipe("drupal11", config);
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  return result.outputs[0]?.fragment;
};

test("an override of a recipe service needs no type", async () => {
  const fragment = await recipeFragment(
    "services: {appserver: {xdebug: true, overrides: {environment: {FOO: bar}}}, database: {portforward: 13306}}\n",
  );
  const plain = await recipeFragment("");
  if (!isPlainRecord(plain)) throw new Error("Expected a converted Drupal fragment.");
  expect(fragment).toEqual(
    mergeLandofiles([
      plain,
      {
        services: {
          appserver: { xdebug: true, environment: { FOO: "bar" } },
          database: { ports: ["13306:3306"] },
        },
      },
    ]),
  );
});

test("an image override gives an untyped recipe service the same result as repeating its type", async () => {
  const image = "overrides: {image: example/php:custom}";
  const untyped = await recipeFragment(`config: {php: "8.3"}\nservices: {appserver: {${image}}}\n`);
  expect(untyped).toHaveProperty("services.appserver.image", "example/php:custom");
  expect(untyped).toHaveProperty("services.appserver.type", "php:{{ recipe.php }}");
});

test("a recipe's nginx companion converts under its Lando 4 name everywhere the file uses it", async () => {
  const result = await convertRecipe(
    "drupal11",
    [
      "config: {via: nginx}",
      "services:",
      "  appserver_nginx: {portforward: 8080, overrides: {environment: {FOO: bar}}}",
      "  worker: {type: 'node:24', overrides: {depends_on: [appserver_nginx]}}",
      "proxy: {appserver_nginx: [mine.lndo.site]}",
      "tooling:",
      "  reload: {service: appserver_nginx, cmd: nginx -s reload}",
      "  pick: {service: ':site', cmd: id, options: {site: {default: appserver_nginx}}}",
      "  both: {cmd: [{appserver_nginx: nginx -t}, {appserver: php -v}]}",
      "events: {post-start: [{appserver_nginx: echo appserver_nginx}]}",
      "",
    ].join("\n"),
  );
  const fragment = loadedSettings(result.outputs[0]?.fragment);
  expect(fragment).toMatchObject({
    services: {
      edge: {
        type: "nginx",
        environment: { FOO: "bar" },
        routes: expect.arrayContaining([expect.objectContaining({ hostname: "mine.lndo.site" })]),
      },
      worker: { depends_on: ["edge"] },
    },
    tooling: {
      reload: { service: "edge" },
      pick: { service: ":site", flags: { site: { default: "edge" } } },
      both: { cmds: [{ service: "edge" }, { service: "appserver" }] },
    },
    events: { "post-start": [{ service: "edge", cmd: "echo appserver_nginx" }] },
  });
  expect(fragment).not.toHaveProperty("services.appserver_nginx");
  const reported = (kind: string) =>
    result.diagnostics
      .filter((entry) => entry.kind === kind && /appserver_nginx/.test(entry.message))
      .map(({ keyPath }) => keyPath.join("."))
      .sort();
  expect(reported("rewritten")).toEqual([
    "events.post-start.0.appserver_nginx",
    "proxy.appserver_nginx",
    "services.appserver_nginx",
    "services.worker.overrides.depends_on.0",
    "tooling.both.cmd.0.appserver_nginx",
    "tooling.pick.options.site.default",
    "tooling.reload.service",
  ]);
  expect(reported("dropped")).toEqual(["services.appserver_nginx.portforward"]);
  expect(reported("unsupported")).toEqual([]);
});

test("a companion of an authored PHP service converts onto the nginx service generated for it", async () => {
  const result = await convertRecipe(
    "drupal11",
    [
      "services:",
      "  site: {type: 'php:8.4', via: nginx, webroot: web}",
      "  site_nginx: {overrides: {environment: {FOO: bar}}}",
      "  search: {type: varnish, backend: site_nginx}",
      "",
    ].join("\n"),
  );
  const fragment = result.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.site-nginx", {
    type: "nginx",
    backend: "site",
    webroot: "web",
    environment: { FOO: "bar" },
  });
  expect(fragment).toHaveProperty("services.search.backend", "site-nginx");
});

test.each([
  ["a catalog type", "services: {appserver_nginx: {type: 'node:24'}}\n", { type: "node:24" }],
  [
    "a Compose image",
    "services: {appserver_nginx: {type: compose, services: {image: redis}}}\n",
    { image: "redis" },
  ],
])("a service named like a companion stays its own service with %s", async (_label, services, expected) => {
  const fragment = loadedSettings(await recipeFragment(`config: {via: nginx}\n${services}`));
  expect(fragment).toMatchObject({ services: { appserver_nginx: expected, edge: { type: "nginx" } } });
});

test("a route to a companion is refused when the converted recipe serves PHP without nginx", async () => {
  const result = await convertRecipe("wordpress", "proxy: {appserver_nginx: [a.lndo.site]}\n");
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toMatchObject([
    { keyPath: ["proxy", "appserver_nginx"], span: expect.any(Object) },
  ]);
});

test("a companion whose Lando 4 name is already taken is refused where the other service is defined", async () => {
  const result = await convertRecipe(
    "drupal11",
    "config: {via: nginx}\nservices: {edge: {type: 'node:24'}}\nproxy: {appserver_nginx: [mine.lndo.site]}\n",
  );
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      keyPath: ["services", "edge"],
      message: expect.stringContaining("appserver_nginx"),
    }),
  );
});

test("a service nobody defines is told to add its type or an image", async () => {
  const result = await convertRecipe("drupal11", "services: {extra: {overrides: {environment: {A: b}}}}\n");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "unsupported",
      keyPath: ["services", "extra"],
      remediation: expect.stringMatching(/type.*image/),
    }),
  );
});

test("a recipe task keeps its command when the file changes only its description", async () => {
  const plain = await recipeFragment("");
  const fragment = await recipeFragment("tooling: {composer: {description: Mine}, drush: false}\n");
  if (!isPlainRecord(plain)) throw new Error("Expected a converted Drupal fragment.");
  expect(fragment).toEqual(
    mergeLandofiles([plain, { tooling: { composer: { description: "Mine" }, drush: false } }]),
  );
});

test("an authored command replaces every spelling and input of the recipe's command", async () => {
  const fragment = await recipeFragment("tooling: {composer: {service: appserver, cmd: my-composer}}\n");
  expect(fragment).toHaveProperty("tooling.composer.cmd", "my-composer");
  for (const field of ["cmds", "flags", "args"])
    expect(fragment).not.toHaveProperty(`tooling.composer.${field}`);
});

test("a file below the one naming the recipe can change the recipe's services and tasks", async () => {
  const translator = await loadBundledTranslator();
  const files = [
    {
      ...document(
        "app:.lando.base.yml",
        ".lando.base.yml",
        "services: {appserver: {xdebug: true}}\ntooling: {drush: {description: Mine}}\n",
      ),
      layerId: "base",
    },
    document("app:.lando.yml", ".lando.yml", "name: legacy-app\nrecipe: drupal11\n"),
  ];
  const result = await Effect.runPromise(
    translator.translate(
      Schema.decodeUnknownSync(ConfigTranslateInput)({
        ...translateInput,
        documents: files,
        selectedSourceIds: files.map(({ sourceId }) => sourceId),
      }),
    ),
  );
  expect(result.diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  // What Lando 3 ran goes below everything the app sets, so it lands in the lowest file.
  expect(result.outputs[0]?.fragment).toEqual({
    services: {
      appserver: {
        xdebug: true,
      },
      database: { creds: { user: "drupal11", password: "drupal11", database: "drupal11" }, ports: ["3306"] },
    },
    tooling: { drush: { description: "Mine" } },
  });
});

test("changes mem in an established conversion-generated command and keeps its port", async () => {
  const original = await convertRecipe(
    "drupal",
    "services: {cache: {type: memcached, port: 11212, mem: 128}}\n",
  );
  const fragment = original.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.cache.command", ["memcached", "-p", "11212", "-m", "128"]);
  const result = await convertOverlay("services: {cache: {mem: 256}}\n", [
    { layerId: "canonical", fragment },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({
    services: { cache: { command: ["memcached", "-p", "11212", "-m", "256"] } },
  });
});

test("keeps the generated Memcached command's listener even without an established port field", async () => {
  const result = await convertOverlay("services: {cache: {mem: 256}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: { cache: { type: "memcached", command: ["memcached", "-p", "11212", "-m", "128"] } },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({
    services: { cache: { command: ["memcached", "-p", "11212", "-m", "256"] } },
  });
});

test("a near-match custom Memcached command still blocks mem and names its established origin", async () => {
  const result = await convertOverlay("services: {cache: {mem: 256}}\n", [
    {
      layerId: "canonical",
      fragment: {
        services: { cache: { type: "memcached", command: ["memcached", "-p", "11212", "-m", "128", "-vv"] } },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.cache.command");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "dropped",
      keyPath: ["services", "cache", "mem"],
      message: expect.stringMatching(/command.*established/i),
    }),
  );
});

test("keeps an established non-recipe service and its HTTP endpoint when adding a recipe", async () => {
  const result = await convertOverlay(
    "recipe: drupal\nservices: {docs: {environment: {MODE: dev}}}\nproxy: {docs: [docs.lndo.site]}\n",
    [
      {
        layerId: "canonical",
        fragment: {
          primary: "docs",
          services: {
            docs: {
              type: "compose",
              image: "nginx:alpine",
              endpoints: [{ kind: "internal", protocol: "http", port: 8088 }],
            },
          },
        },
      },
    ],
  );
  const local = result.outputs[0]?.fragment;
  expect(local).toHaveProperty("services.docs.environment", { MODE: "dev" });
  expect(local).toHaveProperty("services.docs.routes", [{ hostname: "docs.lndo.site", scheme: "both" }]);
});

test.each([
  { recipe: true, primary: "database", expected: "appserver" },
  { recipe: false, primary: "database", expected: "database" },
  { recipe: false, primary: undefined, expected: "worker" },
])("defaults an unqualified event to $expected (recipe: $recipe, primary: $primary)", async (input) => {
  const base = input.recipe
    ? (await convertRecipe("drupal")).outputs[0]?.fragment
    : { services: { cache: { type: "redis" }, database: { type: "mariadb" } } };
  if (!isPlainRecord(base)) throw new Error("Expected an established app fragment.");
  const result = await convertOverlay(
    "services:\n  worker:\n    type: node:24\nevents:\n  post-start: [echo ok]\n",
    [
      {
        layerId: "canonical",
        fragment: { ...base, ...(input.primary === undefined ? {} : { primary: input.primary }) },
      },
    ],
  );
  expect(result.outputs[0]?.fragment).toHaveProperty("events.post-start", [
    { cmd: "echo ok", service: input.expected },
  ]);
});

test.each([
  ["port: 3316", "3316"],
  ['environment: {MYSQL_TCP_PORT: "3317"}', "3317"],
] as const)("portforward uses an already converted listener from %s", async (legacyPort, port) => {
  const canonical = await convertRecipe(
    "drupal",
    `services:\n  database:\n    type: "mariadb:10.11"\n    ${legacyPort}\n`,
  );
  const fragment = canonical.outputs[0]?.fragment;
  expect(fragment).toHaveProperty("services.database.port", Number(port));
  const result = await convertOverlay("services: {database: {portforward: 3308}}\n", [
    { layerId: "canonical", fragment },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ services: { database: { ports: [`3308:${port}`] } } });
});

test("preserves independent service settings and diagnoses an unavailable inherited version", async () => {
  const result = await convertOverlay(
    "services:\n  database:\n    environment: {MODE: dev}\n    overrides: {command: custom-db}\n    portforward: true\n    authentication: mysql_native_password\n",
    [{ layerId: "canonical", fragment: { services: { database: { type: "mysql:42.0" } } } }],
  );
  expect(result.outputs[0]?.fragment).toEqual({
    services: { database: { environment: { MODE: "dev" }, command: ["custom-db"] } },
  });
  expect(result.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "needs-review",
        keyPath: ["services", "database"],
        message: expect.stringContaining("mysql:42.0"),
      }),
      expect.objectContaining({ kind: "dropped", keyPath: ["services", "database", "portforward"] }),
      expect.objectContaining({ kind: "dropped", keyPath: ["services", "database", "authentication"] }),
    ]),
  );
});

test("preserves established Composer tasks and names them for review when a later layer disables Composer", async () => {
  const first = await convertRecipe("wordpress");
  const fragment = first.outputs[0]?.fragment;
  if (typeof fragment !== "object" || fragment === null)
    throw new Error("Expected converted WordPress fragment.");
  const composer = { service: "appserver", cmd: ["composer", "--working-dir=/app/custom"] };
  const createProject = { service: "appserver", cmd: "lando-create-project" };
  const result = await convertOverlay("config: {composer_version: false}\n", [
    {
      layerId: "canonical",
      fragment: { ...fragment, tooling: { composer, "create-project": createProject } },
    },
  ]);
  expect(result.outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.appserver.composer", false);
  expect(result.outputs[0]?.fragment).not.toHaveProperty("tooling.composer");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("tooling.create-project");
  const review = result.diagnostics.find(
    ({ kind, sourceId, keyPath }) =>
      kind === "needs-review" && sourceId === "app:.lando.local.yml" && keyPath.at(-1) === "composer_version",
  );
  expect(review?.message).toContain("composer");
  expect(review?.message).toContain("create-project");
});

test.each(["wordpress", "lemp"])(
  "replaces a %s Composer pin that the new PHP version can't run",
  async (recipe) => {
    const { outputs } = await convertRecipe(recipe, 'config: {php: "8.4", composer_version: "2.7.7"}\n');
    const fragment = outputs[0]?.fragment;
    expect(fragment).toHaveProperty("services.appserver.composer.version", "2.7.7");
    const result = await convertOverlay('config: {php: "8.5"}\n', [{ layerId: "canonical", fragment }]);
    expect(result.outputs[0]?.fragment).toEqual({
      recipe: { options: { php: "8.5" } },
      services: { appserver: { composer: { version: "2" } } },
    });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        sourceId: "app:.lando.local.yml",
        keyPath: ["config", "php"],
        message: expect.stringMatching(/8\.5.*2\.7\.7/),
      }),
    );
  },
);

test("brackets a task in established context but not a task from a higher layer", async () => {
  const { outputs } = await convertRecipe("wordpress", 'config: {php: "8.4"}\n');
  const fragment = outputs[0]?.fragment;
  if (!isPlainRecord(fragment)) throw new Error("Expected a recipe fragment.");
  const task = { service: "appserver", cmd: "ls" };
  const result = await convertOverlay(
    'config: {php: "8.3"}\nevents:\n  post-mine: [ls]\n  post-higher: [ls]\n',
    [
      { layerId: "canonical", fragment: { ...fragment, tooling: { mine: task } } },
      { layerId: "user", fragment: { tooling: { higher: task } } },
    ],
  );
  const local = result.outputs.find(({ targetLayer }) => targetLayer === "local")?.fragment;
  expect(local).toHaveProperty("events.post-mine");
  expect(local).not.toHaveProperty("events.post-higher");
  expect(
    result.diagnostics
      .filter(({ keyPath }) => keyPath[0] === "events")
      .map(({ keyPath, kind }) => [keyPath[1], kind]),
  ).toEqual([
    ["post-mine", "rewritten"],
    ["post-higher", "dropped"],
  ]);
});

test("locates a shadowed recipe option without replacing the authored service value", async () => {
  const { outputs } = await convertRecipe("lamp", "config: {webroot: old}\n");
  const fragment: unknown = outputs[0]?.fragment;
  if (
    !isPlainRecord(fragment) ||
    !isPlainRecord(fragment.services) ||
    !isPlainRecord(fragment.services.appserver)
  )
    throw new Error("Expected a generated appserver.");
  const result = await convertOverlay("config: {webroot: incoming}\n", [
    {
      layerId: "canonical",
      fragment: {
        ...fragment,
        services: { ...fragment.services, appserver: { ...fragment.services.appserver, webroot: "custom" } },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ recipe: { options: { webroot: "incoming" } } });
  expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["config", "webroot"],
      span: expect.any(Object),
    }),
  ]);
});

test("warns once about a different producer digest without erasing established tooling", async () => {
  const { outputs } = await convertRecipe("wordpress", 'config: {php: "8.3"}\n');
  const fragment: unknown = outputs[0]?.fragment;
  if (
    !isPlainRecord(fragment) ||
    !isPlainRecord(fragment.recipe) ||
    !isPlainRecord(fragment.recipe.producer) ||
    !isPlainRecord(fragment.recipe.options)
  )
    throw new Error("Expected generated recipe provenance.");
  const result = await convertOverlay('config: {php: "8.4"}\n', [
    {
      layerId: "canonical",
      fragment: {
        ...fragment,
        recipe: {
          ...fragment.recipe,
          options: { ...fragment.recipe.options, retired: true },
          producer: { ...fragment.recipe.producer, contentDigest: `sha256:${"0".repeat(64)}` },
        },
        tooling: { mine: { service: "appserver", cmd: "ls" } },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ recipe: { options: { php: "8.4" } } });
  expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["config"],
      span: expect.any(Object),
    }),
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["config", "php"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 1, column: 10 }) }),
      compatibility: expect.objectContaining({
        service: "appserver",
        phpVersion: "8.4",
        missing: expect.arrayContaining(["soap"]),
      }),
    }),
  ]);
});

test("does not recreate a deleted appserver when enabling a variant that changes its dependencies", async () => {
  const fragment = await convertWithoutVariants("wordpress");
  if (!isPlainRecord(fragment) || !isPlainRecord(fragment.services))
    throw new Error("Expected recipe services.");
  const { appserver: _deleted, ...services } = fragment.services;
  const result = await convertOverlay("config: {redis: true}\n", [
    { layerId: "canonical", fragment: { ...fragment, services } },
  ]);
  expect(result.outputs[0]?.fragment).toHaveProperty("services.cache.type", "redis");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("services.appserver");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      sourceId: "app:.lando.local.yml",
      keyPath: ["config", "redis"],
    }),
  );
});

test("turning off Composer removes only unchanged generated tasks", async () => {
  const { outputs } = await convertRecipe("wordpress");
  const fragment = outputs[0]?.fragment;
  if (!isPlainRecord(fragment) || !isPlainRecord(fragment.tooling))
    throw new Error("Expected recipe tooling.");
  const result = await convertOverlay("config: {composer_version: false}\n", [
    {
      layerId: "canonical",
      fragment: {
        ...fragment,
        tooling: {
          ...fragment.tooling,
          composer: { service: "appserver", cmd: ["composer", "--working-dir=/custom"] },
        },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).toHaveProperty("tooling.create-project._tag", "LandofileReset");
  expect(result.outputs[0]?.fragment).not.toHaveProperty("tooling.composer");
});

test.each(["wordpress", "lemp"])(
  "restores generated tooling when a later layer re-enables Composer in %s",
  async (recipe) => {
    const { outputs } = await convertRecipe(recipe, "config: {composer_version: false}\n");
    const fragment = outputs[0]?.fragment;
    const result = await convertOverlay('config: {composer_version: "2"}\n', [
      { layerId: "canonical", fragment },
    ]);
    const local = result.outputs[0]?.fragment;
    expect(local).toHaveProperty("services.appserver.composer.version", "2");
    expect(local).toHaveProperty("tooling.create-project.cmd", "lando-create-project");
  },
);

test.each(["wordpress", "lemp"])(
  "turns a pinned Composer off when a later layer asks for it in %s",
  async (recipe) => {
    const { outputs } = await convertRecipe(recipe, 'config: {php: "8.4", composer_version: "2.7.7"}\n');
    expect(outputs[0]?.fragment).toHaveProperty("services.appserver.composer.version", "2.7.7");
    const result = await convertOverlay("config: {composer_version: false}\n", [
      { layerId: "canonical", fragment: outputs[0]?.fragment },
    ]);
    const local = result.outputs[0]?.fragment;
    expect(local).toHaveProperty("services.appserver.composer", false);
    expect(local).toHaveProperty("tooling.create-project._tag", "LandofileReset");
    // The converted file looks the same when the pin was under services, and then Lando 3 kept Composer.
    expect(result.diagnostics.filter(({ kind }) => kind === "needs-review")).toEqual([
      expect.objectContaining({
        keyPath: ["config", "composer_version"],
        message: expect.stringContaining("that won over this in Lando 3"),
      }),
    ]);
  },
);

test.each(["wordpress", "lamp"])(
  "checks a later Composer pin against the PHP version edited in the converted %s file",
  async (recipe) => {
    const { outputs } = await convertRecipe(recipe, 'config: {php: "8.3"}\n');
    const fragment = mergeLandofiles([
      Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(outputs[0]?.fragment),
      { services: { appserver: { type: "php:8.5" } } },
    ]);
    const result = await convertOverlay('config: {composer_version: "2.7.7"}\n', [
      { layerId: "canonical", fragment },
    ]);
    expect(JSON.stringify(result.outputs)).not.toContain("2.7.7");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        keyPath: ["config", "composer_version"],
        message: expect.stringContaining("PHP 8.5"),
      }),
    );
  },
);

test("replaces a later layer that changes nothing", async () => {
  const { outputs } = await convertRecipe("wordpress", 'config: {php: "8.3"}\n');
  const result = await convertOverlay('config: {php: "8.3"}\n', [
    { layerId: "canonical", fragment: outputs[0]?.fragment },
  ]);
  expect(result.outputs.map(({ targetLayer, fragment }) => ({ targetLayer, fragment }))).toEqual([
    { targetLayer: "local", fragment: {} },
  ]);
});

test("keeps Composer tooling disabled when a later layer only changes PHP", async () => {
  const { outputs } = await convertRecipe("wordpress", 'config: {php: "8.3", composer_version: false}\n');
  const result = await convertOverlay('config: {php: "8.4"}\n', [
    { layerId: "canonical", fragment: outputs[0]?.fragment },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ recipe: { options: { php: "8.4" } } });
});

test("an explicit Composer change replaces the retained pin without replacing its packages", async () => {
  const { outputs } = await convertRecipe("wordpress", 'config: {php: "8.4", composer_version: "2.7.7"}\n');
  const fragment: unknown = outputs[0]?.fragment;
  if (
    !isPlainRecord(fragment) ||
    !isPlainRecord(fragment.services) ||
    !isPlainRecord(fragment.services.appserver)
  )
    throw new Error("Expected generated appserver.");
  const result = await convertOverlay('config: {composer_version: "2"}\n', [
    {
      layerId: "canonical",
      fragment: {
        ...fragment,
        services: {
          ...fragment.services,
          appserver: {
            ...fragment.services.appserver,
            composer: { version: "2.7.7", packages: { "hirak/prestissimo": "^0.3" } },
          },
        },
      },
    },
  ]);
  expect(result.outputs[0]?.fragment).toEqual({ services: { appserver: { composer: { version: "2" } } } });
});

test("switches recipes without resetting edits or options used by surviving values", async () => {
  const fragment = await convertWithoutVariants("lamp", "config: {webroot: public}\n");
  if (
    !isPlainRecord(fragment) ||
    !isPlainRecord(fragment.services) ||
    !isPlainRecord(fragment.services.appserver)
  )
    throw new Error("Expected generated appserver.");
  const result = await convertOverlay("recipe: wordpress\n", [
    {
      layerId: "canonical",
      fragment: {
        ...fragment,
        services: {
          ...fragment.services,
          extra: { type: "redis", environment: { WEBROOT: "{{ recipe.webroot }}" } },
          appserver: { ...fragment.services.appserver, webroot: "custom" },
        },
        tooling: { mine: { service: "appserver", cmd: ["ls", "{{ recipe.webroot }}"] } },
      },
    },
  ]);
  const local = result.outputs[0]?.fragment;
  expect(local).toHaveProperty("recipe.id", "wordpress");
  expect(local).not.toHaveProperty("services.extra");
  expect(local).not.toHaveProperty("tooling.mine");
  expect(local).not.toHaveProperty("services.appserver.webroot");
  expect(local).not.toHaveProperty("recipe.options.webroot");
  expect(local).toHaveProperty("recipe.options.composer._tag", "LandofileReset");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["recipe"],
      message: expect.stringMatching(/lamp.*wordpress/),
    }),
  );
  expect(
    result.diagnostics.filter(
      ({ kind, message }) => kind === "needs-review" && message.includes("recipe.options.webroot"),
    ),
  ).toEqual([
    expect.objectContaining({
      keyPath: ["recipe"],
      message: expect.stringMatching(/services\.extra\.environment\.WEBROOT.*tooling\.mine\.cmd\[1\]/),
    }),
  ]);
});

describe("ConfigTranslator contract — bundled lando3", () => {
  test("the bundled lando3 translator passes the contract suite", async () => {
    const translator = await loadBundledTranslator();
    expect(translator.id).toBe("lando3");
    expect(translator.encode).toBeUndefined();
    const harness: ConfigTranslatorContractHarness = {
      name: "lando3",
      translator,
      translateInput,
      detectInput,
      nonMatchingDetectInput,
    };
    const exit = await Effect.runPromiseExit(runConfigTranslatorContractSuite(harness));
    if (exit._tag === "Failure") {
      throw new Error(`Contract failure: ${JSON.stringify(exit.cause, null, 2)}`);
    }
    expect(exit._tag).toBe("Success");
  });

  test("the manifest contribution and the lazy loader agree on the translator id", () => {
    const declared = lando3.plugin.manifest.contributes?.configTranslators?.map(({ id }) => id) ?? [];
    expect(declared).toEqual(["lando3"]);
    expect([...(lando3.plugin.configTranslators?.keys() ?? [])]).toEqual(declared);
  });

  test("the bundled doctor checks agree with the declared contributions", () => {
    const declared = [lando3.lando3LeftoversCheck, lando3.lando3ShadowCheck];
    expect(declared.map(({ id }) => id)).toEqual(["lando3-leftovers", "lando3-shadow"]);
    expect(lando3.plugin.doctorChecks).toEqual(declared);
  });

  test("an injected port set reaches the translator the loader builds", async () => {
    let redacted = 0;
    const injected = lando3.makeLando3Plugin({
      serviceFacts: serviceTypeFacts(),
      decomposers: new Map(),
      recipeOptions: new Map(),
      redactor: {
        redactString: (text: string) => {
          redacted += 1;
          return text;
        },
        redactPrefix: (text: string) => ({ text, open: undefined }),
        redactValue: (value: unknown) => value,
      },
    });
    const loader = injected.configTranslators?.get(lando3.LANDO3_TRANSLATOR_ID);
    expect(loader).toBeDefined();
    if (loader === undefined) throw new Error("Missing bundled Lando 3 translator loader");
    const translator = await loader();
    expect(translator.id).toBe("lando3");

    const broken = Schema.decodeUnknownSync(ConfigTranslateInput)({
      _tag: "landofile-document-set",
      documents: [document("app:.lando.yml", ".lando.yml", "name: a\n\tbad: 1\n")],
      mode: "full",
      selectedSourceIds: ["app:.lando.yml"],
      currentLowerV4Fragments: [],
      writableLayerIds: ["canonical"],
    });
    const exit = await Effect.runPromiseExit(translator.translate(broken));
    expect(exit._tag).toBe("Failure");
    expect(redacted).toBeGreaterThan(0);
  });

  test("a second contributor of the lando3 id fails closed naming both producers", () => {
    const rival: LandoPluginModule = {
      name: "@acme/rival-lando3",
      manifest: Schema.decodeSync(PluginManifest)({
        name: "@acme/rival-lando3",
        version: "0.0.0",
        api: 4,
        enabled: true,
        contributes: {
          configTranslators: [
            {
              id: lando3.LANDO3_TRANSLATOR_ID,
              module: "./src/translator.ts",
              inputKinds: [lando3.LANDO3_TRANSLATOR_ID],
              summary: "A rival contributor of the same id.",
            },
          ],
        },
      }),
      configTranslators: lando3.makeConfigTranslators(),
    };
    const index = makePluginCapabilityIndex([lando3.plugin, rival]);
    expect(index._tag).toBe("Failure");
    if (index._tag !== "Failure") return;
    expect(index.failure._tag).toBe("ConfigTranslatorConflictError");
    expect(index.failure.message).toContain("lando3");
    expect(index.failure.message).toContain("@lando/lando3");
    expect(index.failure.message).toContain("@acme/rival-lando3");
  });

  test("one contributor of the lando3 id resolves cleanly", () => {
    const index = makePluginCapabilityIndex([lando3.plugin]);
    expect(index._tag).toBe("Success");
  });
});

import { serviceTypeFacts } from "@lando/service-lando";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { emitConverted } from "../cli/lando3-corpus-fixture.ts";

test("a removal that would also hide a recipe option's setting asks for review at the removing key", async () => {
  const translator = await loadBundledTranslator();
  const hidden = async (lower: string) => {
    const { diagnostics } = await Effect.runPromise(
      translator.translate(
        Schema.decodeUnknownSync(ConfigTranslateInput)({
          ...translateInput,
          documents: [
            document(
              "app:.lando.yml",
              ".lando.yml",
              `name: legacy-app\nrecipe: drupal11\nservices: {appserver: {overrides: {environment: {${lower}: mine}}}}\n`,
            ),
            {
              ...document(
                "app:.lando.local.yml",
                ".lando.local.yml",
                `services: {appserver: {overrides: {environment: {${lower}: null}}}}\n`,
              ),
              layerId: "local",
            },
          ],
          selectedSourceIds: ["app:.lando.yml", "app:.lando.local.yml"],
          writableLayerIds: ["canonical", "local"],
        }),
      ),
    );
    return diagnostics.filter(
      ({ kind, sourceId }) => kind === "needs-review" && sourceId === "app:.lando.local.yml",
    );
  };
  expect(await hidden("SIMPLETEST_DB")).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["services", "appserver", "overrides", "environment", "SIMPLETEST_DB"],
      message: expect.stringContaining("{{ recipe.testing }}"),
    }),
  ]);
  expect(await hidden("ONLY_MINE")).toEqual([]);
});

test.each([
  { recipe: "backdrop", option: undefined },
  { recipe: "drupal11", option: "webserver option is nginx: set via: nginx under config" },
])("companion settings without an nginx service get one $recipe answer", async ({ recipe, option }) => {
  const overrides = "services: {appserver_nginx: {overrides: {ports: ['8080:80']}}}\n";
  const routed = `${overrides}proxy: {appserver_nginx: [mine.lndo.site]}\n`;
  const lower = (await convertRecipe(recipe)).outputs[0]?.fragment;
  for (const { diagnostics } of [
    await convertRecipe(recipe, routed),
    await convertOverlay(routed, [{ layerId: "canonical", fragment: lower }]),
  ]) {
    const unsupported = diagnostics.filter(({ kind }) => kind === "unsupported");
    expect(unsupported).toEqual([
      expect.objectContaining({
        keyPath: ["services", "appserver_nginx"],
        message: "No nginx service fronts appserver in the converted app, so appserver_nginx does not exist.",
      }),
    ]);
    if (option === undefined) expect(unsupported[0]?.remediation).not.toContain("option");
    else expect(unsupported[0]?.remediation).toContain(option);
  }
});

test("a mail catcher that names a web server the app no longer has still converts", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "backdrop",
    "services: {mail: {type: mailpit, mailFrom: [appserver_nginx, appserver]}}\n",
  );
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "mail"],
      message: expect.stringContaining("the mail of appserver_nginx"),
    }),
  );
  expect(outputs.at(-1)?.fragment).toHaveProperty("services.mail.mailFrom", ["appserver"]);
});

test("an established service that keeps a companion's old name can still be customized", async () => {
  const { diagnostics, outputs } = await convertOverlay(
    "services: {appserver_nginx: {overrides: {environment: {FOO: bar}}}}\nproxy: {appserver_nginx: [mine.lndo.site]}\n",
    [
      {
        layerId: "canonical",
        fragment: {
          services: { appserver: { type: "php:8.4" }, appserver_nginx: { type: "nginx" } },
        },
      },
    ],
  );
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  expect(outputs[0]?.fragment).toHaveProperty("services.appserver_nginx.environment", { FOO: "bar" });
});

const PHP_CONFIG =
  "xdebug: true, build_root: [apt-get update], build: [composer install], run_root: [date], config: {php: php.ini, server: server.conf, vhosts: vhosts.conf, database: my.cnf}";
const PHP_SERVICES =
  "xdebug: true, build_as_root_internal: [apt-get update], build_internal: [composer install], run_as_root_internal: [date], config: {php: php.ini, server: server.conf, vhosts: vhosts.conf}";
const PHP_DATABASE = "config: {database: my.cnf}";
const settingCases: readonly (readonly [recipe: string, config: string, services: string])[] = [
  ...["lamp", "laravel", "symfony", "backdrop", "joomla", "wordpress"].map(
    (recipe) =>
      [
        recipe,
        `${PHP_CONFIG}, via: "nginx:1.17"`,
        `appserver: {${PHP_SERVICES}, via: "nginx:1.17"}, database: {${PHP_DATABASE}}`,
      ] as const,
  ),
  ["lamp", "via: apache", "appserver: {via: apache}"],
  [
    "drupal11",
    // PHP with Apache had no server file.
    PHP_CONFIG.replace("server: server.conf, ", ""),
    `appserver: {${PHP_SERVICES.replace("server: server.conf, ", "")}}, database: {${PHP_DATABASE}}`,
  ],
  [
    "drupal11",
    "drush_uri: 'https://a.test'",
    "appserver: {overrides: {environment: {DRUSH_OPTIONS_URI: 'https://a.test'}}}",
  ],
  [
    "drupal9",
    "drush_uri: 'https://a.test'",
    "appserver: {overrides: {environment: {DRUSH_OPTIONS_URI: 'https://a.test'}}}",
  ],
  [
    "lemp",
    `${PHP_CONFIG}, via: nginx, webroot: web, database: "mysql:8.0", composer: {phpunit/phpunit: "^11"}`,
    `appserver: {${PHP_SERVICES}, webroot: web, composer: {phpunit/phpunit: "^11"}}, database: {type: "mysql:8.0", ${PHP_DATABASE}}`,
  ],
  [
    "wordpress",
    'webroot: web, database: "mysql:8.0"',
    'appserver: {webroot: web}, database: {type: "mysql:8.0"}',
  ],
  ["symfony", "cache: memcached", "cache: {type: memcached, portforward: true}"],
  [
    "mean",
    'port: 8080, command: npm run dev, build: [npm ci], globals: {gulp-cli: latest}, ssl: true, database: "mongo:7.0"',
    'api: {port: 8080, command: npm run dev, build_internal: [npm ci], globals: {gulp-cli: latest}, ssl: true}, database: {type: "mongo:7.0"}',
  ],
  ["lamp", "services: {mail: {type: mailhog}}", "mail: {type: mailhog}"],
];

test.each(["laravel", "symfony"])(
  "%s config {cache: redis} turns on the recipe's Redis with the settings Lando 3 gave it",
  async (recipe) => {
    const { outputs } = await convertRecipe(recipe, "config: {cache: redis}\n");
    expect(outputs[0]?.fragment).toHaveProperty("recipe.options.redis", true);
    expect(loadedSettings(outputs[0]?.fragment)).toMatchObject({
      services: {
        appserver: { extensions: ["redis"], depends_on: expect.arrayContaining(["cache"]) },
        cache: { type: "redis:7", ports: ["6379"], persist: true },
      },
    });
  },
);

test.each(settingCases)(
  "%s config {%s} converts as the service settings Lando 3 made of it",
  async (recipe, config, services) => {
    const fromConfig = await convertRecipe(recipe, `config: {${config}}\n`);
    const fromServices = await convertRecipe(recipe, `services: {${services}}\n`);
    expect(fromConfig.outputs[0]?.fragment).toEqual(fromServices.outputs[0]?.fragment);
    expect(fromConfig.outputs[0]?.fragment).not.toEqual((await convertRecipe(recipe)).outputs[0]?.fragment);
    // The author wrote only config, so nothing points anywhere else.
    expect(
      fromConfig.diagnostics.filter(({ keyPath }) => !["config", "recipe"].includes(String(keyPath[0]))),
    ).toEqual([]);
    expect(fromConfig.diagnostics.filter(({ kind }) => kind === "dropped" || kind === "unsupported")).toEqual(
      [],
    );

    // The same settings in a later file, over the app already converted, add only themselves.
    const lower = [
      { layerId: "canonical", fragment: (await convertRecipe(recipe)).outputs[0]?.fragment },
    ] as const;
    const overlay = await convertOverlay(`config: {${config}}\n`, lower);
    expect(overlay.outputs[0]?.fragment).toEqual(
      (await convertOverlay(`services: {${services}}\n`, lower)).outputs[0]?.fragment,
    );
    expect(overlay.outputs[0]?.fragment).toHaveProperty("services");
  },
);

test("settings under services win over the recipe config, key by key", async () => {
  const config =
    'config: {xdebug: true, webroot: low, database: "mysql:8.4", build: [one], config: {php: low.ini, vhosts: low.conf}}\n';
  const services =
    'services: {appserver: {webroot: high, build: [two], config: {php: high.ini}}, database: {type: "mysql:8.0"}}\n';
  const { diagnostics, outputs } = await convertRecipe("lemp", `${config}${services}`);
  expect(diagnostics.map(({ keyPath }) => keyPath)).toContainEqual(["config", "config", "vhosts"]);
  expect(outputs[0]?.fragment).toMatchObject({
    services: {
      appserver: {
        xdebug: true,
        webroot: "high",
        build: { prepare: [{ run: "one" }, { run: "two" }] },
        configFiles: { php: "high.ini" },
      },
      web: { webroot: "high" },
      database: { type: "mysql:8.0" },
    },
  });
});

test("an explicit database version change is reported where it was written", async () => {
  const { diagnostics } = await convertRecipe("lemp", 'config: {database: "mysql:5.5"}\n');
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["config", "database"],
      remediation: expect.stringContaining("services.database.type"),
      span: expect.objectContaining({ start: expect.objectContaining({ line: 3 }) }),
    }),
  );
});

test.each([
  ["lamp", "drush: 8", ["drush"], "did nothing with config.drush"],
  ["lamp", "ssl: true", ["ssl"], "did nothing with config.ssl"],
  ["drupal11", "drush: 13", ["drush"], "did nothing with config.drush"],
  ["drupal10", "drush: 12", ["drush"], "Lando 3's drupal10 recipe did nothing with config.drush"],
  ["mean", "via: nginx", ["via"], "did nothing with config.via"],
  ["mean", "config: {php: php.ini}", ["config", "php"], "did nothing with config.config.php"],
  ["laravel", "cache: none", ["cache"], "did nothing with config.cache"],
  ["backdrop", "bee: 1.x-1.x", ["bee"], "Bee version"],
  ["wordpress", "version: '7.4'", ["version"], "WP-CLI version"],
  ["lemp", "webroot: ~", ["webroot"], "config.webroot has no value"],
  ["lemp", "config: !load files.yml", ["config"], "was not read"],
  ["lamp", "proxyService: database", ["proxyService"], "default URL"],
  ["lamp", "defaultFiles: {php: php.ini}", ["defaultFiles"], "default config files"],
  ["lemp", "via: apache", ["via"], "still serves PHP with nginx, through web"],
])("%s config {%s} is dropped with what Lando 3 did with it", async (recipe, config, path, message) => {
  const { diagnostics, outputs } = await convertRecipe(recipe, `config: {${config}}\n`);
  expect(diagnostics.filter(({ kind }) => kind === "dropped")).toEqual([
    expect.objectContaining({ keyPath: ["config", ...path], message: expect.stringContaining(message) }),
  ]);
  expect(outputs[0]?.fragment).toEqual((await convertRecipe(recipe)).outputs[0]?.fragment);
});

test("a lemp app asked for Apache keeps its nginx, so what runs there converts", async () => {
  const task =
    'tooling: {greet: {service: ":s", cmd: echo hi, options: {s: {default: appserver_nginx, describe: Where}}}}\n';
  const { diagnostics, outputs } = await convertRecipe("lemp", `config: {via: apache}\n${task}`);
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("tooling.greet.flags.s.default", "web");
});

test("a PHP service moved behind nginx takes the recipe's route and URL with it", async () => {
  const { outputs } = await convertRecipe(
    "wordpress",
    "config: {via: nginx}\nproxy: {appserver_nginx: [mine.lndo.site]}\n",
  );
  const app = loadedSettings(outputs[0]?.fragment);
  const url = '{{ services["appserver-nginx"].url }}';
  expect(app).toMatchObject({
    services: {
      appserver: { via: "fpm", environment: { WP_HOME: url } },
      "appserver-nginx": {
        type: "nginx",
        backend: "appserver",
        routes: [
          { hostname: "{{ app.name }}.{{ router.defaultDomain }}" },
          expect.objectContaining({ hostname: "mine.lndo.site" }),
        ],
      },
    },
    tooling: { "wp-install": { cmd: ["wp", "core", "install", `--url=${url}`] } },
  });
  for (const key of ["routes", "port", "allowOverride"])
    expect(app).not.toHaveProperty(`services.appserver.${key}`);
  expect(JSON.stringify(app)).not.toContain("services.appserver.url");
});

test("the service a MEAN app called appserver is api everywhere the file names it", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "mean",
    "services: {appserver: {port: 8080}}\nproxy: {appserver: ['a.lndo.site:8080']}\ntooling: {t: {service: appserver, cmd: npm t}}\n",
  );
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
  const app = loadedSettings(outputs[0]?.fragment);
  expect(app).toMatchObject({
    services: {
      api: {
        port: 8080,
        routes: expect.arrayContaining([expect.objectContaining({ hostname: "a.lndo.site" })]),
      },
    },
    tooling: { t: { service: "api" } },
  });
  expect(app).not.toHaveProperty("services.appserver");
});

test.each([
  ["", ["port 80"]],
  ["config: {command: npm run dev}\n", ["port 80", "npm install"]],
  ["config: {port: 8080, command: npm run dev}\n", ["npm install"]],
  ["config: {port: 8080, command: yarn dev, build: [yarn]}\n", []],
  ["config: {port: 8080}\n", []],
  ["services: {appserver: {port: 8080, command: npm run dev}}\n", ["npm install"]],
])("a MEAN app keeps the Lando 3 defaults it relied on: %j", async (config, kept) => {
  const { diagnostics } = await convertRecipe("mean", config);
  const notes = diagnostics.filter(
    ({ kind, message }) => kind === "generated" && !message.includes("generated this layer"),
  );
  expect(notes).toEqual(
    kept.map((text) =>
      expect.objectContaining({
        kind: "generated",
        keyPath: ["recipe"],
        message: expect.stringContaining(text),
        span: expect.any(Object),
      }),
    ),
  );
  // Nobody wrote the defaults, so only a setting in the file counts as naming the appserver.
  expect(diagnostics.filter(({ kind }) => kind === "rewritten")).toHaveLength(config === "" ? 0 : 1);
});

test("a later MEAN file adds only the PATH its command needs to an app already converted", async () => {
  // As lando init writes it: the app listens on the recipe's own port.
  const lower = [
    {
      layerId: "canonical",
      fragment: (await convertRecipe("mean", "config: {port: 3000}\n")).outputs[0]?.fragment,
    },
  ] as const;
  for (const recipe of ["", "recipe: mean\n"]) {
    const { diagnostics, outputs } = await convertOverlay(`${recipe}config: {command: npm run dev}\n`, lower);
    expect(outputs[0]?.fragment).toHaveProperty("services", {
      api: {
        command: "npm run dev",
        environment: { PATH: expect.stringContaining("/app/node_modules/.bin") },
      },
    });
    expect(diagnostics.filter(({ message }) => message.startsWith("Kept "))).toEqual([]);
  }
});

test.each([
  ["environment", '{PORT: "8080"}', "PORT"],
  ["environment", '["PORT=8080"]', 0],
])("a MEAN app that routes to its PORT in %s: %s keeps that port", async (_key, environment, at) => {
  const app = `services: {appserver: {overrides: {environment: ${environment}}}}\nproxy: {appserver: ['a.lndo.site:8080']}\n`;
  const { diagnostics, outputs } = await convertRecipe("mean", app);
  expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("services.api.port", 8080);
  expect(
    diagnostics.filter(({ message }) => /port/iu.test(message)).map(({ kind, keyPath }) => [kind, keyPath]),
  ).toEqual([["needs-review", ["services", "appserver", "overrides", "environment", at]]]);
});

// Lando 3 ignored PORT and served a MEAN app on config.port, or on 80.
test.each([
  ["", 80],
  ["config: {port: 4000}\n", 4000],
  ["proxy: {appserver: [a.lndo.site]}\n", 80],
])("a MEAN app whose PORT nothing reaches stays on its Lando 3 port: %j", async (more, port) => {
  const { diagnostics, outputs } = await convertRecipe(
    "mean",
    `services: {appserver: {overrides: {environment: {PORT: "3000", KEEP: a}}}}\n${more}`,
  );
  const app = loadedSettings(outputs[0]?.fragment);
  expect(app).toHaveProperty("services.api.port", port);
  expect(app).toHaveProperty("services.api.environment.KEEP", "a");
  expect(app).not.toHaveProperty("services.api.environment.PORT");
  expect(diagnostics.filter(({ message }) => message.includes("PORT 3000"))).toEqual([
    expect.objectContaining({ kind: "needs-review", message: expect.stringContaining(`on port ${port}`) }),
  ]);
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
});

test("a MEAN port an earlier file sets through PORT is kept", async () => {
  const translator = await loadBundledTranslator();
  const { outputs } = await Effect.runPromise(
    translator.translate(
      Schema.decodeUnknownSync(ConfigTranslateInput)({
        ...translateInput,
        documents: [
          {
            ...document(
              "app:.lando.dist.yml",
              ".lando.dist.yml",
              'services: {appserver: {overrides: {environment: {PORT: "8080"}}}}\nproxy: {appserver: ["a.lndo.site:8080"]}\n',
            ),
            layerId: "dist",
          },
          document("app:.lando.yml", ".lando.yml", "name: legacy-app\nrecipe: mean\n"),
        ],
        selectedSourceIds: ["app:.lando.dist.yml", "app:.lando.yml"],
        writableLayerIds: ["dist", "canonical"],
      }),
    ),
  );
  const native = outputs.map(({ fragment }) => decodeLandofileSourceValue(fragment)).filter(isPlainRecord);
  expect(Result.getOrThrow(mergeRecipeLayers(native))).toHaveProperty("services.api.port", 8080);
});

// Each row: the version Lando 3 ran and what the app runs now, as the note lists them.
test.each([
  ["lamp", { php: "8.1", database: "mysql:8.0", webroot: "." }, ["PHP 7.4 to 8.1", "MySQL 5.7 to 8.0"]],
  ["lemp", { php: "8.3", database: "mysql:8.0", webroot: "." }, ["MySQL 5.7 to 8.0"]],
  ["laravel", { php: "8.3", database: "mysql:8.0", webroot: "." }, ["MySQL 5.7 to 8.0"]],
  ["symfony", { php: "8.2", database: "mysql:8.0", webroot: "." }, ["MySQL 5.7 to 8.0"]],
  ["wordpress", { php: "8.1", database: "mysql:8.0" }, ["PHP 7.4 to 8.1", "MySQL 5.7 to 8.0"]],
  ["backdrop", { php: "8.2", database: "mariadb:10.11", webroot: "." }, ["MariaDB 10.6 to 10.11"]],
  ["joomla", { php: "8.1", database: "mysql:8.0", webroot: "." }, ["PHP 7.4 to 8.1", "MySQL 5.7 to 8.0"]],
  ["drupal7", { php: "8.1", database: "mysql:8.0", webroot: "." }, ["PHP 7.4 to 8.1", "MySQL 5.7 to 8.0"]],
  ["drupal9", { php: "8.1", database: "mysql:8.0", webroot: "." }, ["PHP 8.0 to 8.1", "MySQL 5.7 to 8.0"]],
  ["drupal10", { php: "8.1", database: "mysql:8.0", webroot: "." }, ["MySQL 5.7 to 8.0"]],
  ["drupal11", { php: "8.3", database: "mysql:8.0", webroot: "." }, []],
  ["mean", { node: "22", database: "mongodb:7" }, ["Node.js 18 to 22"]],
] as const)("a bare %s app keeps what Lando 3 ran, or says what changes", async (recipe, runs, changes) => {
  const { diagnostics, outputs } = await convertRecipe(recipe);
  const services = Object.values(loadedSettings(outputs[0]?.fragment).services ?? {}).filter(isPlainRecord);
  const types = Object.values(serviceTypes(outputs[0]?.fragment));
  expect(types).toContain(runs.database);
  expect(types).toContain("php" in runs ? `php:${runs.php}` : `node:${runs.node}`);
  if ("webroot" in runs)
    for (const service of services)
      if (service.webroot !== undefined)
        expect([runs.webroot, "{{ recipe.webroot }}"]).toContain(String(service.webroot));
  const recipeOptions = Object(loadedSettings(outputs[0]?.fragment)).recipe.options;
  if (recipe !== "lemp" && recipe !== "wordpress" && recipe !== "mean")
    expect(recipeOptions).toHaveProperty("webroot", ".");
  const notes = diagnostics.filter(
    ({ message, compatibility }) => compatibility === undefined && message.includes("version"),
  );
  expect(notes).toHaveLength(changes.length === 0 ? 0 : 1);
  for (const change of changes)
    expect(notes[0]).toMatchObject({
      kind: "needs-review",
      keyPath: ["recipe"],
      message: expect.stringContaining(change),
    });
  if (notes.length > 0)
    expect(notes[0]?.remediation?.includes("Export the database")).toBe(
      changes.some((text) => !text.startsWith("Node")),
    );
  // Only a release the author wrote narrows to its line with a note.
  expect(diagnostics.filter(({ message }) => message.includes("became"))).toEqual([]);
  const advice = notes[0]?.remediation ?? "";
  if (recipe === "drupal7" || recipe === "drupal9") {
    expect(advice).toContain(recipe === "drupal7" ? "7.92" : "9.4");
    expect(advice).not.toMatch(/check.*app.*PHP/i);
  } else if (changes.some((change) => change.startsWith("PHP 7.4"))) {
    expect(advice).toMatch(/check.*PHP 8\.1/i);
  }
});

test.each([
  ["lamp", "mysql", "mysql:8.0", "MySQL 5.7 to 8.0"],
  ["lamp", "mariadb", "mariadb:10.11", "MariaDB 10.3 to 10.11"],
  ["lamp", "postgres", "postgres:15", "PostgreSQL 10 to 15"],
  ["wordpress", "mariadb", "mariadb:10.11", "MariaDB 10.3 to 10.11"],
  ["laravel", "postgres", "postgres:15", "PostgreSQL 10 to 15"],
  ["drupal7", "postgres", "postgres:15", "PostgreSQL 10 to 15"],
  ["drupal9", "mariadb", "mariadb:10.11", "MariaDB 10.3 to 10.11"],
  ["drupal10", "postgres", "postgres:15", "PostgreSQL 12 to 15"],
  ["drupal11", "mysql", "mysql:8.0", undefined],
  ["drupal11", "mariadb", "mariadb:10.11", "MariaDB 10.6 to 10.11"],
  ["drupal11", "postgres", "postgres:16", undefined],
  ["symfony", "mysql:8.4", "mysql:8.4", undefined],
  ["lamp", "mysql:5.7", "mysql:8.0", "MySQL 5.7 to 8.0"],
  ["laravel", "mysql:5.7", "mysql:8.0", "MySQL 5.7 to 8.0"],
  ["drupal11", "mysql:8.4", "mysql:8.4", undefined],
  // Lando 4 ships this one, and the recipe's option doesn't offer it.
  ["drupal11", "postgres:15", "postgres:15", undefined],
])("config.database on %s: %s runs %s", async (recipe, database, type, change) => {
  const { diagnostics, outputs } = await convertRecipe(recipe, `config: {database: "${database}"}\n`);
  expect(serviceTypes(outputs[0]?.fragment)).toHaveProperty("database", type);
  const notes = diagnostics.filter(({ message }) => / \d[\d.]* to \d/u.test(message));
  expect(notes.some(({ message }) => message.includes(`${change}`))).toBe(change !== undefined);
  expect(notes.every(({ message }) => change !== undefined || !/SQL|MariaDB/u.test(message))).toBe(true);
});

test.each([
  ["symfony", "", "mysql:8.0"],
  ["symfony", 'config: {database: "mysql:8.4"}\n', "mysql:8.4"],
  ["laravel", "", "mysql:8.0"],
])("%s takes its MySQL from the recipe's option: %j", async (recipe, config, option) => {
  const { outputs, diagnostics } = await convertRecipe(recipe, config);
  const app = loadedSettings(outputs[0]?.fragment);
  expect(app).toHaveProperty("recipe.options.database", option);
  expect(app).toHaveProperty("services.database.type", "{{ recipe.database }}");
  expect(diagnostics.some(({ remediation }) => remediation?.includes("services.database.type"))).toBe(false);
});

test.each([
  ["mysql:8.4", "mysql:8.4", "{{ recipe.database }}"],
  ["postgres:14", "postgres:16", "{{ recipe.database }}"],
  ["postgres:15", "postgres:18", "postgres:15"],
])(
  "a Drupal database on %s keeps the connection settings of its own software",
  async (database, option, type) => {
    const { outputs } = await convertRecipe("drupal11", `config: {database: "${database}"}\n`);
    const app = loadedSettings(outputs[0]?.fragment);
    expect(app).toHaveProperty("recipe.options.database", option);
    expect(app).toHaveProperty("services.database.type", type);
  },
);

test("a converted Symfony app connects to MySQL as MySQL", async () => {
  const { outputs } = await convertRecipe("symfony");
  const app = Object(loadedSettings(outputs[0]?.fragment));
  const url = Result.getOrThrow(
    parseLandofileValueEither(app.services.appserver.environment.DATABASE_URL, { filePath: ".lando.yml" }),
  );
  const connectionUrl = "mysql://u:p@database:3306/d";
  expect(
    Result.getOrThrow(
      evaluateTemplateEither(url, {
        recipe: app.recipe.options,
        services: { database: { connectionUrl } },
      }),
    ),
  ).toBe("mysql://u:p@database:3306/d?serverVersion=8.0.0&charset=utf8mb4");
});

test("the app's own service decides its version", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "lamp",
    'services: {appserver: {type: "php:8.2"}, database: {type: "mariadb:10.11"}}\n',
  );
  const { services } = loadedSettings(outputs[0]?.fragment);
  expect(services).toMatchObject({ appserver: { type: "php:8.2" }, database: { type: "mariadb:10.11" } });
  expect(diagnostics.filter(({ message }) => message.includes("every version"))).toEqual([]);
});

test("reviews every version moved by a service under config.services", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "lamp",
    `config:
  php: "8.3"
  database: mysql:8.0
  services:
    worker: {type: "node:18"}
    warehouse: {type: "mysql:5.7"}
    legacy-php: {type: "lamp-php:7.4"}
    custom: {api: 4, type: lando, image: "node:18"}
`,
  );
  expect(serviceTypes(outputs[0]?.fragment)).toMatchObject({
    worker: "node:22",
    warehouse: "mysql:8.0",
    "legacy-php": "php:8.1",
    custom: "lando",
  });
  const notes = diagnostics.filter(({ message }) => message.includes("every version this app ran"));
  expect(notes).toEqual([
    expect.objectContaining({
      keyPath: ["config", "services", "worker", "type"],
    }),
  ]);
  for (const move of ["Node.js 18 to 22", "MySQL 5.7 to 8.0", "PHP 7.4 to 8.1"])
    expect(notes[0]?.message).toContain(move);
  for (const setting of [
    "services.worker.type",
    "services.warehouse.type",
    "services.legacy-php.type",
    "Export the database",
  ])
    expect(notes[0]?.remediation).toContain(setting);
  expect(notes[0]?.remediation).not.toContain("services.custom.type");
  expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("services.custom.image", "node:18");
});

test.each([
  ["appserver", 'type: "php:8.3"', 'php: "7.4"', "type", "php:8.3"],
  ["appserver", 'overrides: {image: "custom/php:7.4"}', 'php: "7.4"', "image", "custom/php:7.4"],
  ["database", 'overrides: {image: "mysql:5.7"}', 'database: "mysql:5.7"', "image", "mysql:5.7"],
] as const)(
  "does not review a recipe version shadowed by the %s's %s",
  async (service, own, option, key, value) => {
    const setup = `services: {${service}: {${own}}}\n`;
    const overlay = `config: {${option}}\n`;
    const base = (await convertRecipe("lamp", setup)).outputs[0]?.fragment;
    const incremental = await convertOverlay(overlay, [{ layerId: "canonical", fragment: base }]);
    const together = await convertRecipe("lamp", `${setup}${overlay}`);
    const moved = ({ message }: { readonly message: string }) =>
      message.includes("every version this app ran") &&
      message.includes(service === "database" ? "MySQL" : "PHP");
    expect(together.diagnostics.filter(moved)).toEqual([]);
    expect(incremental.diagnostics.filter(moved)).toEqual([]);
    const merged = Result.getOrThrow(
      mergeRecipeLayers(
        [base, ...incremental.outputs.map(({ fragment }) => fragment)].map((fragment) => {
          const decoded = decodeLandofileSourceValue(fragment);
          if (!isPlainRecord(decoded)) throw new Error("Expected a converted fragment.");
          return decoded;
        }),
      ),
    );
    expect(merged).toHaveProperty(`services.${service}.${key}`, value);
    const combined = loadedSettings(together.outputs[0]?.fragment);
    const runtime = (fragment: typeof merged) => {
      const entry = isPlainRecord(fragment.services) ? fragment.services[service] : undefined;
      return isPlainRecord(entry) ? { type: entry.type, image: entry.image } : undefined;
    };
    expect(runtime(merged)).toEqual(runtime(combined));
  },
);

test("a database image the app picked keeps its own version", async () => {
  for (const recipe of ["lamp", "wordpress"]) {
    const { diagnostics, outputs } = await convertRecipe(
      recipe,
      'services: {database: {overrides: {image: "mysql:5.7"}}}\n',
    );
    expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("services.database", {
      ...Object(loadedSettings(outputs[0]?.fragment).services).database,
      type: "mysql",
      image: "mysql:5.7",
    });
    expect(diagnostics.filter(({ message }) => /MySQL 5\.7|mysql 5\.7/u.test(message))).toEqual([]);
  }
});

test("Laravel's bare redis cache moves from Redis 5", async () => {
  const { diagnostics, outputs } = await convertRecipe("laravel", "config: {cache: redis}\n");
  expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("services.cache.type", "redis:7");
  expect(diagnostics.filter(({ message }) => message.includes("Redis 5 to 7"))).toHaveLength(1);
  expect(diagnostics.filter(({ message }) => message.includes("redis 7.4"))).toEqual([]);
});

test("only build hooks the author wrote ask for a review", async () => {
  const reviews = async (config: string) =>
    (await convertRecipe("mean", `config: ${config}\n`)).diagnostics
      .filter(({ message }) => message.startsWith("Build hooks were split by phase"))
      .map(({ kind, keyPath }) => [kind, keyPath.join(".")]);
  // Lando 3 ran npm install before the command on its own.
  expect(await reviews("{command: npm run dev}")).toEqual([]);
  expect(await reviews("{command: npm run dev, build: [yarn]}")).toEqual([["needs-review", "config.build"]]);
});

test("a MEAN app's own api service is not merged into the app", async () => {
  const { diagnostics } = await convertRecipe("mean", 'services: {api: {type: "node:22"}}\n');
  expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([
    expect.objectContaining({
      keyPath: ["services", "api"],
      message: expect.stringContaining("The recipe's appserver is named api in Lando 4"),
    }),
  ]);
});

const NGINX_APP = "config: {via: nginx}\n";
test("a dependency no condition can hold is reported where it was written", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "drupal11",
    `${NGINX_APP}services: {worker: {type: "node:24", overrides: {depends_on: [appserver_nginx, database]}}}\n`,
  );
  expect(outputs[0]?.fragment).toHaveProperty("services.worker.depends_on", ["edge", "database"]);
  expect(diagnostics.filter(({ message }) => message.includes("exists only when"))).toEqual([
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "worker", "overrides", "depends_on", 0],
      message: expect.stringMatching(/needs edge, which exists only when .*recipe\.webserver, "nginx"/u),
      remediation: expect.stringContaining("services.worker.depends_on"),
    }),
  ]);
});

test("event steps that need different conditional services stay in order and are each reported", async () => {
  const { diagnostics, outputs } = await convertRecipe(
    "drupal11",
    "config: {via: nginx, testing: true}\nevents: {post-start: [{appserver: echo a}, {appserver_nginx: nginx -t}, {chrome: echo b}]}\n",
  );
  expect(outputs[0]?.fragment).toHaveProperty("events.post-start", [
    { service: "appserver", cmd: "echo a" },
    { service: "edge", cmd: "nginx -t" },
    { service: "chrome", cmd: "echo b" },
  ]);
  expect(
    diagnostics
      .filter(({ message }) => message.includes("exists only when"))
      .map(({ kind, keyPath }) => [kind, keyPath]),
  ).toEqual([
    ["needs-review", ["events", "post-start", 1, "appserver_nginx"]],
    ["needs-review", ["events", "post-start", 2, "chrome"]],
  ]);
});

test.each([
  [
    "events: {post-phpunit: [{appserver: echo a}, {appserver_nginx: nginx -t}]}",
    ["events", "post-phpunit", 1, "appserver_nginx"],
  ],
  ["tooling: {phpunit: {service: appserver_nginx}}", ["tooling", "phpunit", "service"]],
  [
    "services: {chrome: {overrides: {depends_on: [appserver_nginx]}}}",
    ["services", "chrome", "overrides", "depends_on", 0],
  ],
])("a setting that follows one option reports the service another option adds: %s", async (uses, at) => {
  const { diagnostics } = await convertRecipe("drupal11", `config: {via: nginx, testing: true}\n${uses}\n`);
  expect(
    diagnostics
      .filter(({ message }) => message.includes("needs edge"))
      .map(({ kind, keyPath }) => [kind, keyPath]),
  ).toEqual([["needs-review", at]]);
});

test("a service another file defines keeps its own API 4 defaults", async () => {
  const lower = [
    {
      layerId: "canonical",
      fragment: {
        services: {
          web: { type: "lando", image: "nginx:1.27", tls: { cert: false } },
          raw: { type: "compose", image: "nginx:1.27", appMount: "/app" },
        },
      },
    },
  ] as const;
  const { outputs } = await convertOverlay(
    "services: {web: {api: 4, type: lando, overrides: {environment: {A: b}}}, raw: {api: 4, type: l337, environment: {A: b}}}\n",
    lower,
  );
  expect(outputs[0]?.fragment).toEqual({
    services: { web: { environment: { A: "b" } }, raw: { environment: { A: "b" } } },
  });
});

const convertOver = async (config: string, recipe = "drupal11") =>
  convertOverlay(config, [
    { layerId: "canonical", fragment: (await convertRecipe(recipe)).outputs[0]?.fragment },
  ]);

test.each([
  ["config: {php: null}\n", /^config\.php is not a supported value/u],
  ["config: {via: bogus}\n", /^config\.via is not a supported value/u],
  ["config: !load recipe.yml\n", /^config is a tagged file reference/u],
])("a later file is refused for the settings a full conversion refuses: %s", async (config, message) => {
  await expect(convertOver(config)).rejects.toMatchObject({
    _tag: "ConfigTranslateError",
    message: expect.stringMatching(message),
  });
});

test.each([
  ["pantheon", /pantheon is a hosting-platform recipe/u],
  ["drupal6", /drupal6/u],
])("a later file that names %s is refused as in a full conversion", async (recipe, message) => {
  await expect(convertOver(`recipe: ${recipe}\n`)).rejects.toMatchObject({
    _tag: "ConfigTranslateError",
    message: expect.stringMatching(message),
  });
});

test("a later file cannot switch live Drupal variants to drupal7", async () => {
  await expect(convertOver("recipe: drupal7\n")).rejects.toMatchObject({
    _tag: "ConfigTranslateError",
    remediation: expect.stringContaining("lando init --recipe lamp"),
    diagnostics: [
      expect.objectContaining({ kind: "unsupported", sourceId: "app:.lando.local.yml", keyPath: ["recipe"] }),
    ],
  });
});

test("a later file can name drupal7 over a non-recipe base", async () => {
  const { outputs } = await convertOverlay("recipe: drupal7\n", [
    { layerId: "canonical", fragment: { name: "legacy-app" } },
  ]);
  expect(outputs[0]?.fragment).toMatchObject({ recipe: { id: "lamp", options: { php: "8.1" } } });
});

/** Convert the selected files of an app whose other files are the given Lando 4 fragments. */
const convertSelected = async (
  files: Readonly<Record<string, string>>,
  selected: readonly string[],
  established: Readonly<Record<string, unknown>> = {},
) => {
  const layerOf = (name: string) =>
    name === ".lando.yml" ? "canonical" : name === ".lando.recipe.yml" ? "dist" : name.split(".")[2];
  const translator = await loadBundledTranslator();
  return Effect.runPromise(
    translator
      .translate(
        Schema.decodeUnknownSync(ConfigTranslateInput)({
          ...translateInput,
          documents: Object.entries(files).map(([name, text]) => ({
            ...document(name, name, name in established ? lando4Text(established[name]) : text),
            layerId: layerOf(name),
          })),
          mode: "single-layer",
          selectedSourceIds: selected,
          writableLayerIds: [...new Set(selected.map(layerOf))],
          currentLowerV4Fragments: Object.entries(established).map(([name, fragment]) => ({
            layerId: layerOf(name),
            fragment,
          })),
        }),
      )
      .pipe(Effect.result),
  );
};

const NAMED = "recipe: drupal11\n";
// In appserver, it would need the PATH Lando 3 ran commands with.
const TASK = { tooling: { hi: { service: "database", cmd: "echo hi" } } };
const EXTRA = { services: { extra: { type: "node:24" } } };
// The recipe's composer task sets cmds, which has to go for this cmd to run.
const REPLACES_TASK = `${NAMED}services: {appserver: {overrides: {environment: {A: b}}}}
tooling: {composer: {service: appserver, cmd: echo mine}}
`;
const WHEN_APACHE = {
  variants: [
    {
      when: '{{ eq(recipe.webserver, "apache") }}',
      config: { services: { appserver: { environment: { HELD: "1" } } } },
    },
  ],
};
test.each([
  ["above", ".lando.local.yml", TASK, NAMED],
  ["below", ".lando.base.yml", TASK, NAMED],
  ["below, defining a service", ".lando.base.yml", EXTRA, NAMED],
  ["below, defining a service, when a task replaces the recipe's", ".lando.base.yml", EXTRA, REPLACES_TASK],
  ["below, with settings for a recipe option", ".lando.base.yml", WHEN_APACHE, NAMED],
])("the recipe stays live with a Lando 4 file %s", async (_name, other, fragment, source) => {
  const files = { ".lando.yml": source };
  const alone = Result.getOrThrow(await convertSelected(files, [".lando.yml"]));
  const beside = Result.getOrThrow(
    await convertSelected({ ...files, [other]: Bun.YAML.stringify(fragment, null, 2) }, [".lando.yml"], {
      [other]: fragment,
    }),
  );
  expect(alone.outputs[0]?.fragment).toHaveProperty("variants");
  expect(beside.outputs).toEqual(alone.outputs);
});

// Everyone gets the converted file, and only some people have the local one.
test.each([
  ["another setting", { environment: { EXTRA: "yes" } }],
  ["another PHP version", { type: "php:8.4" }],
  ["a custom image", { image: "custom/php:8.3" }],
  ["a replacement build context", { build: { context: "./php" } }],
] as const)(
  "reviews the PHP a converted file gives when a kept file above it has %s",
  async (_label, appserver) => {
    const { diagnostics } = Result.getOrThrow(
      await convertSelected(
        { ".lando.yml": "recipe: lamp\nconfig: {php: '8.3'}\n", ".lando.local.yml": "" },
        [".lando.yml"],
        { ".lando.local.yml": { services: { appserver } } },
      ),
    );
    expect(diagnostics.filter(({ compatibility }) => compatibility?._tag === "PhpExtensions")).toEqual([
      expect.objectContaining({
        keyPath: ["config", "php"],
        compatibility: expect.objectContaining({ service: "appserver", phpVersion: "8.3" }),
      }),
    ]);
  },
);

const sections = [
  "compose",
  "config",
  "env_file",
  "events",
  "excludes",
  "keys",
  "networks",
  "plugins",
  "proxy",
  "services",
  "tooling",
  "volumes",
];
test.each(sections.flatMap((section) => ["null", "[]", "{}"].map((value) => [section, value] as const)))(
  "an empty %s: %s says so at most once and converts",
  async (section, value) => {
    for (const recipe of ["", "recipe: lamp\n"]) {
      const text = `name: app\n${recipe}${section}: ${value}\n`;
      const { outputs, diagnostics } = Result.getOrThrow(
        await convertSelected({ ".lando.yml": text }, [".lando.yml"]),
      );
      const about = diagnostics.filter(({ keyPath }) => keyPath[0] === section);
      expect(about.length).toBeLessThanOrEqual(1);
      if (value !== "{}") expect(about.map(({ kind }) => kind)).toEqual(["dropped"]);
      expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
      const { outputs: without } = Result.getOrThrow(
        await convertSelected({ ".lando.yml": `name: app\n${recipe}` }, [".lando.yml"]),
      );
      // The layout can still name the empty section.
      const settings = (converted: typeof outputs) => converted.map(({ layout: _, ...output }) => output);
      expect(settings(outputs)).toEqual(settings(without));
    }
  },
);

test("a later file reports when it moves an unshipped Composer version to 2", async () => {
  const kinds = async (version: string) =>
    (await convertOver(`config: {composer_version: ${version}}\n`)).diagnostics
      .filter(({ kind }) => kind !== "generated")
      .map(({ kind, keyPath }) => [kind, keyPath]);
  expect(await kinds("1")).toEqual([["needs-review", ["config", "composer_version"]]]);
  expect(await kinds("2.0.7")).toEqual([["needs-review", ["config", "composer_version"]]]);
});

test.each([
  ["2.7.7", { version: "2.7.7" }, undefined],
  // The recipe file below still defines the task that creates a project with Composer.
  ["false", false, { "create-project": { _tag: "LandofileReset" } }],
] as const)(
  "a later file keeps composer_version: %s for a recipe without that option",
  async (version, composer, tooling) => {
    const { diagnostics, outputs } = await convertOver(`config: {composer_version: ${version}}\n`, "lemp");
    expect(outputs[0]?.fragment).toEqual({
      services: { appserver: { composer } },
      ...(tooling === undefined ? {} : { tooling }),
    });
    expect(diagnostics.filter(({ kind }) => !["generated", "rewritten"].includes(kind))).toEqual([]);
  },
);

test.each([
  ["lemp", "database: 'mysql:8.0'", "services: {appserver: , database: }"],
  ["lemp", "database: 'mysql:8.0'", "services:"],
  ["lemp", "database: 'mysql:8.0'", "tooling:"],
  ["laravel", "cache: redis", "services: {cache: }"],
])("%s settings from config: {%s} survive an empty %s", async (recipe, setting, empty) => {
  const config = `config: {xdebug: true, ${setting}, tooling: {hello: {service: appserver, cmd: echo hi}}}\n`;
  const settings = async (extra: string) => {
    const { services, tooling } = await convertWithoutVariants(recipe, `${config}${extra}\n`);
    return { services, tooling };
  };
  expect(await settings(empty)).toEqual(await settings(""));
});

test.each([
  ["off", "nginx", "apache"],
  ["on", "apache", "nginx"],
])(
  "a generated nginx service turned %s by a higher file takes its settings along",
  async (_way, low, high) => {
    const translator = await loadBundledTranslator();
    const { diagnostics, outputs } = await Effect.runPromise(
      translator.translate(
        Schema.decodeUnknownSync(ConfigTranslateInput)({
          ...translateInput,
          documents: [
            document(
              "app:.lando.yml",
              ".lando.yml",
              `name: legacy-app\nrecipe: lamp\nservices: {appserver: {via: ${low}}, appserver_nginx: {overrides: {environment: {FOO: bar}}}}\nproxy: {appserver_nginx: [mine.lndo.site]}\n`,
            ),
            {
              ...document(
                "app:.lando.local.yml",
                ".lando.local.yml",
                `services: {appserver: {via: ${high}}}\n`,
              ),
              layerId: "local",
            },
          ],
          selectedSourceIds: ["app:.lando.yml", "app:.lando.local.yml"],
        }),
      ),
    );
    expect(diagnostics.filter(({ kind }) => kind === "unsupported")).toEqual([]);
    const native = outputs.map(({ fragment }) => decodeLandofileSourceValue(fragment)).filter(isPlainRecord);
    const nginx = {
      services: {
        "appserver-nginx": {
          type: "nginx",
          environment: { FOO: "bar" },
          routes: expect.arrayContaining([expect.objectContaining({ hostname: "mine.lndo.site" })]),
        },
      },
    };
    const states = [native.slice(0, 1), native].map((layers) => Result.getOrThrow(mergeRecipeLayers(layers)));
    const [on, off] = low === "nginx" ? states : states.toReversed();
    expect(on).toMatchObject(nginx);
    expect(off).not.toHaveProperty(["services", "appserver-nginx"]);
  },
);

test.each([
  ["drupal11", "apache:2.4", "apache"],
  ["drupal11", "nginx:1.29", "nginx"],
])("a %s app with via: %s runs %s and says the version changes", async (recipe, via, server) => {
  const { diagnostics, outputs } = await convertRecipe(recipe, `config: {via: '${via}'}\n`);
  expect(outputs[0]?.fragment).toHaveProperty("recipe.options.webserver", server);
  expect(diagnostics.filter(({ keyPath }) => keyPath.join(".") === "config.via")).toEqual([
    expect.objectContaining({
      kind: "needs-review",
      message: expect.stringContaining(`${via} became ${server}`),
    }),
  ]);
});

test("a web server Lando 4 doesn't have is still refused", async () => {
  await expect(convertRecipe("drupal11", "config: {via: 'caddy:2'}\n")).rejects.toThrow();
});

const versionNotes = (diagnostics: readonly { readonly message: string }[]) =>
  diagnostics.flatMap(({ message }) => (message.includes("every version") ? [message] : []));

test("the version note leaves out a service that runs the app's own image", async () => {
  const { diagnostics } = await convertRecipe(
    "wordpress",
    "services: {appserver: {overrides: {image: 'example/php:7.4'}}}\n",
  );
  expect(versionNotes(diagnostics)).toEqual([expect.not.stringContaining("PHP")]);
});

test("the version note leaves out versions a later shared file picks", async () => {
  const translator = await loadBundledTranslator();
  const files = [
    ["dist", ".lando.dist.yml", "name: legacy-app\nrecipe: lamp\n"],
    ["canonical", ".lando.yml", "config: {php: '8.2'}\n"],
    ["local", ".lando.local.yml", "config: {database: 'mysql:8.0'}\n"],
  ] as const;
  const { diagnostics } = await Effect.runPromise(
    translator.translate(
      Schema.decodeUnknownSync(ConfigTranslateInput)({
        ...translateInput,
        documents: files.map(([layerId, name, text]) => ({
          ...document(`app:${name}`, name, text),
          layerId,
        })),
        selectedSourceIds: files.map(([, name]) => `app:${name}`),
        writableLayerIds: ["dist", "canonical", "local"],
      }),
    ),
  );
  // The local file is one person's, so the others still move from MySQL 5.7.
  expect(versionNotes(diagnostics)).toEqual([expect.stringContaining("these change: MySQL 5.7 to 8.0.")]);
});

test("the recipe's database option follows the app's own database service", async () => {
  const { outputs } = await convertRecipe(
    "drupal11",
    "config: {database: 'postgres:16'}\nservices: {database: {type: 'mysql:8.0'}}\n",
  );
  expect(outputs[0]?.fragment).toHaveProperty("recipe.options.database", "mysql:8.0");
});

test.each(["", "config: {via: nginx}\n"])(
  "a cache on the default address of a WordPress app becomes its URL: %j",
  async (config) => {
    const { outputs } = await convertRecipe(
      "wordpress",
      `${config}services: {edge: {type: 'varnish:6'}}\nproxy: {edge: [legacy-app.lndo.site]}\n`,
    );
    const app = loadedSettings(outputs[0]?.fragment);
    const url = '{{ services["edge"].url }}';
    expect(app).toHaveProperty("services.appserver.environment.WP_HOME", url);
    expect(app).toHaveProperty("tooling.wp-install.cmd", ["wp", "core", "install", `--url=${url}`]);
    expect(JSON.stringify(app.services)).not.toContain("router.defaultDomain");
  },
);

const LIVE_WEBROOT = '{{ path.resolve("/app", recipe.webroot) }}';

test.each([
  [{ ".lando.yml": `${NAMED}services: {appserver: {app_mount: disabled}}\n` }],
  [{ ".lando.dist.yml": "services: {appserver: {app_mount: disabled}}\n", ".lando.yml": NAMED }],
  [{ ".lando.dist.yml": NAMED, ".lando.yml": "services: {appserver: {app_mount: disabled}}\n" }],
])("a recipe service without the app mounted keeps following the webroot option: %j", async (files) => {
  const { outputs } = Result.getOrThrow(await convertSelected(files, Object.keys(files)));
  const app = mergeLandofiles(
    outputs.map(({ fragment }) => decodeLandofileSourceValue(fragment)).filter(isPlainRecord),
  );
  expect(app).toHaveProperty(
    "services.appserver",
    expect.objectContaining({ appMount: false, webroot: LIVE_WEBROOT }),
  );
});

test("a local file can turn the mount off over a converted recipe", async () => {
  const fragment = (await convertRecipe("drupal11", "services: {appserver: {build: [make site]}}\n"))
    .outputs[0]?.fragment;
  const { outputs, diagnostics } = await convertOverlay("services: {appserver: {app_mount: disabled}}\n", [
    { layerId: "canonical", fragment },
  ]);
  expect(outputs[0]?.fragment).toEqual({
    services: { appserver: { appMount: false, webroot: LIVE_WEBROOT } },
  });
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      kind: "needs-review",
      keyPath: ["services", "appserver", "app_mount"],
      message: expect.stringContaining("is lost"),
    }),
  );
});

test("the nginx in front of an unmounted lemp service keeps the app and its own webroot", async () => {
  const { outputs } = await convertRecipe(
    "lemp",
    "config: {webroot: web}\nservices: {appserver: {app_mount: disabled}}\n",
  );
  const app = loadedSettings(outputs[0]?.fragment);
  expect(app).toHaveProperty("services.appserver.webroot", "/app/web");
  expect(app).toHaveProperty("services.web.webroot", "web");
  expect(app).not.toHaveProperty("services.web.appMount");
});

test.each(["image: php:7.4-apache", "command: apache2-foreground"])(
  "an appserver with its own %s drops the Apache settings Lando 4 refuses beside it",
  async (setting) => {
    const { outputs, diagnostics } = await convertRecipe(
      "wordpress",
      `services: {appserver: {overrides: {${setting}}}}\n`,
    );
    const app = loadedSettings(outputs[0]?.fragment);
    expect(app).not.toHaveProperty("services.appserver.allowOverride");
    expect(app).not.toHaveProperty("services.appserver.uploadDirs");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "needs-review",
        keyPath: ["services", "appserver", "overrides", setting.split(":")[0]],
        message: expect.stringContaining("Lando 3 set up Apache here"),
      }),
    );
  },
);

test.each([
  ["mean", "api", ["api"]],
  ["lamp", "appserver", undefined],
])(
  "Varnish in front of %s waits for a check only when its backend has one",
  async (recipe, backend, waits) => {
    const { outputs } = await convertRecipe(
      recipe,
      "services: {edge2: {type: 'varnish:6'}}\nproxy: {edge2: [app.example.test]}\n",
    );
    expect(loadedSettings(outputs[0]?.fragment)).toHaveProperty("services.edge2", {
      type: "varnish:6",
      backend,
      routes: [{ hostname: "app.example.test", scheme: "both" }],
      ...(waits === undefined ? {} : { depends_on: waits }),
    });
  },
);
