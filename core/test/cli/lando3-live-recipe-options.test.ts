import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord, mergeLandofiles, override, reset } from "@lando/sdk/landofile";
import { selectRecipeVariants } from "@lando/sdk/recipes";
import {
  type ConfigTranslateOutput,
  ConfigTranslateSourceId,
  type RecipeOptionType,
  type RecipeOptionValue,
} from "@lando/sdk/schema";
import type { RecipeDecomposerFactory } from "@lando/sdk/services";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import {
  convertedFileName,
  emitConverted,
  legacyDocumentSet,
  readCorpusFiles,
  readCorpusSets,
} from "./lando3-corpus-fixture.ts";

type Options = Readonly<Record<string, RecipeOptionValue>>;
type Files = Readonly<Record<string, string>>;
type Mapping = Readonly<Record<string, unknown>>;

const ports = await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {});

/** The production translator, with every recipe's output replaced when `recipe` is given. */
const convert = async (
  input: ReturnType<typeof legacyDocumentSet>,
  decomposers: ReadonlyMap<string, RecipeDecomposerFactory> = ports.decomposers,
) => {
  const load = makeConfigTranslators({ ...ports, decomposers }).get("lando3");
  if (load === undefined) throw new Error("Missing production lando3 translator");
  const result = await Effect.runPromise((await load()).translate(input).pipe(Effect.result));
  if (Result.isFailure(result)) return undefined;
  if (result.success.diagnostics.some(({ kind }) => kind === "unsupported")) return undefined;
  return result.success.outputs;
};

/** What init would generate and select for these options, with nothing left conditional. */
const selectedRecipe = (changed: Options): ReadonlyMap<string, RecipeDecomposerFactory> =>
  new Map(
    [...ports.decomposers].map(([id, factory]) => [
      id,
      (recipePorts) => {
        const decomposer = factory(recipePorts);
        return {
          ...decomposer,
          decompose: (input) =>
            decomposer.decompose({ ...input, options: { ...input.options, ...changed } }).pipe(
              Effect.map((result) => ({
                ...result,
                fragment: Result.getOrThrow(selectRecipeVariants(result.fragment, result.provenance.options)),
              })),
            ),
        };
      },
    ]),
  );

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-live-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const load = async (files: Files) => {
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(join(app, name), text)));
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  return JSON.parse(JSON.stringify(document).replaceAll(app, "<app>")) as Mapping;
};

const optionsOf = (fragment: unknown): Options => {
  const recipe = isPlainRecord(fragment) ? fragment.recipe : undefined;
  return isPlainRecord(recipe) && isPlainRecord(recipe.options) ? (recipe.options as Options) : {};
};

/** The converted files after a person changes options where they are set. */
const edited = (outputs: readonly ConfigTranslateOutput[], changed: Options): Files =>
  Object.fromEntries(
    outputs.map(({ targetLayer, fragment }, index) => {
      const own = Object.entries(changed).filter(
        ([key]) =>
          outputs.findLastIndex((output) => Object.hasOwn(optionsOf(output.fragment), key)) === index,
      );
      const next =
        own.length === 0 || !isPlainRecord(fragment) || !isPlainRecord(fragment.recipe)
          ? fragment
          : {
              ...fragment,
              recipe: {
                ...fragment.recipe,
                options: { ...optionsOf(fragment), ...Object.fromEntries(own) },
              },
            };
      return [convertedFileName(targetLayer), Result.getOrThrow(emitConverted(next))];
    }),
  );

const finiteValues = (type: RecipeOptionType | undefined): readonly RecipeOptionValue[] => {
  switch (type?.kind) {
    case "boolean":
      return [true, false];
    case "enum":
      return type.values;
    case "optional":
      return finiteValues(type.inner);
    default:
      return [];
  }
};

/** Every single finite change, and for Drupal the pairs whose variants touch the same service. */
const alternatives = (outputs: readonly ConfigTranslateOutput[]): readonly Options[] => {
  const id = outputs
    .map(({ fragment }) => {
      const recipe: unknown = isPlainRecord(fragment) ? fragment.recipe : undefined;
      return isPlainRecord(recipe) ? recipe.id : undefined;
    })
    .findLast((value) => typeof value === "string");
  if (typeof id !== "string") return [];
  const current: Options = Object.assign({}, ...outputs.map(({ fragment }) => optionsOf(fragment)));
  const single = Object.entries(ports.recipeOptions.get(id)?.optionTypes ?? {}).flatMap(([name, type]) =>
    finiteValues(type)
      .filter((value) => value !== current[name])
      .map((value) => ({ [name]: value })),
  );
  const pairs =
    id === "drupal"
      ? ["apache", "nginx"].flatMap((webserver) => [
          { webserver, testing: true },
          { webserver, cron: true },
        ])
      : [];
  return [{}, ...single, ...pairs];
};

const mapping = (value: unknown): Mapping => (isPlainRecord(value) ? value : {});

const legacy = (files: Files) =>
  legacyDocumentSet(
    Object.entries(files).map(([name, text]) => ({
      sourceId: name,
      name,
      bytes: new TextEncoder().encode(text),
    })),
  );

const sets = await readCorpusSets();
const recipeSets = (
  await Promise.all(
    sets.map(async (set) => {
      const input = legacyDocumentSet(await readCorpusFiles(set));
      const outputs = await convert(input);
      return outputs === undefined || alternatives(outputs).length === 0
        ? []
        : [{ id: set.id, input, outputs }];
    }),
  )
).flat();

test("the corpus still supplies converted recipe apps", () => {
  expect(recipeSets.length).toBeGreaterThan(30);
});

/** The document with the database settings of another, which conversion wrote and an option change keeps. */
const withDatabaseOf = (converted: Mapping, app: Mapping): Mapping => {
  const services = mapping(app.services);
  if (!Object.hasOwn(services, "database")) return app;
  const { creds, environment, ports: published } = mapping(mapping(converted.services).database);
  const kept = Object.entries({ creds, environment, ports: published }).filter(
    ([, value]) => value !== undefined,
  );
  const others = Object.entries(mapping(services.database)).filter(
    ([key]) => !["creds", "environment", "ports"].includes(key),
  );
  return {
    ...app,
    services: { ...services, database: Object.fromEntries([...others, ...kept]) },
  };
};

// Freezing before conversion strands Laravel's MySQL config when SQLite is selected and drops
// Symfony's generated REDIS_URL when Memcached occupies cache. Live variants keep the MySQL
// config with its service and keep both Symfony's authored Memcached and the variant's REDIS_URL.
const liveVariantChecks = [
  {
    id: "laravel/examples/laravel-custom",
    matches: (changed: Options) => changed.database === "sqlite",
    check: (app: Mapping, converted: Mapping) => {
      expect(converted).toHaveProperty("services.database.configFiles.server", "config/mysql.cnf");
      expect(app).not.toHaveProperty("services.database");
      expect(app).not.toHaveProperty("services.appserver.depends_on");
      expect(app).toHaveProperty("services.appserver.sqlite.path", "database/database.sqlite");
      expect(app).toHaveProperty("services.appserver.dotenv.values.DB_CONNECTION", "sqlite");
    },
  },
  {
    id: "symfony/examples/symfony-custom",
    matches: (changed: Options) => changed.redis === true,
    check: (app: Mapping) => {
      expect(app).toHaveProperty("services.cache.type", "memcached");
      expect(app).toHaveProperty(
        "services.appserver.environment.REDIS_URL",
        "{{ services.cache.connectionUrl }}",
      );
    },
  },
] as const;

test.each(recipeSets)(
  "$id follows every recipe option it was converted with",
  async ({ id, input, outputs }) => {
    const converted = await load(edited(outputs, {}));
    for (const changed of alternatives(outputs)) {
      const app = await load(edited(outputs, changed));
      const liveVariant = liveVariantChecks.find((entry) => entry.id === id && entry.matches(changed));
      if (liveVariant !== undefined) {
        liveVariant.check(app, converted);
        continue;
      }
      const expected = await convert(input, selectedRecipe(changed));
      if (expected === undefined) throw new Error(`No expected document for ${JSON.stringify(changed)}`);
      expect({ changed, app }).toEqual({
        changed,
        app: withDatabaseOf(converted, await load(edited(expected, {}))),
      });
    }
  },
);

const route = (hostname: string) => ({ hostname, scheme: "both" });
const when = (condition: boolean, settings: Mapping): Mapping => (condition ? settings : {});

interface Fixture {
  readonly name: string;
  readonly recipe: string;
  readonly files: Files;
  /** The Lando 4 settings a person would write by hand for the Lando 3 ones, under these options. */
  readonly authored: (options: Options) => readonly Mapping[];
}

/** An app's own PHP settings file decides, so Lando 3's settings are not written over it. */
const OWN_PHP_INI = { configFiles: { php: "conf/php.ini" }, environment: { PHP_MEMORY_LIMIT: "1G" } };
const PHP_PATH =
  "/app/vendor/bin:/app/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/www/.composer/vendor/bin";
const NODE_PATH =
  "/app/node_modules/.bin:/var/www/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const NODE_WORKER = { type: "node:24" };
const D11 = 'recipe: drupal11\nconfig: {webroot: web, php: "8.3"}\n';
// The databases Lando 3 ran, for the recipes with no option for one.
const MYSQL = { services: { database: { type: "mysql:8.0" } } };
const MONGO = { services: { database: { type: "mongodb:7" } } };
const NPM_INSTALL = { prepare: [{ run: "npm install" }] };
const composerPackages = (version: RecipeOptionValue | undefined, packages: Mapping): Mapping => ({
  services: { appserver: { composer: { version, packages } } },
});
const EDGE_USES = `services:
  appserver_nginx: {overrides: {environment: {FOO: bar}}}
  worker: {type: "node:24", overrides: {depends_on: [database, appserver_nginx]}}
proxy: {appserver_nginx: [mine.lndo.site]}
tooling: {reload: {service: appserver_nginx, cmd: nginx -s reload}}
events: {post-start: [{appserver_nginx: nginx -t}, {appserver: echo a}]}
`;
/** `EDGE_USES` in Lando 4: everything that names the companion comes and goes with nginx. */
const edgeUses = ({ webserver }: Options): readonly Mapping[] => [
  {
    services: { worker: { ...NODE_WORKER, depends_on: ["database"] } },
    events: { "post-start": [{ service: "appserver", cmd: "echo a" }] },
  },
  when(webserver === "nginx", {
    services: {
      edge: { environment: { FOO: "bar" }, routes: [route("mine.lndo.site")] },
      worker: { depends_on: ["edge"] },
    },
    tooling: { reload: { service: "edge", cmd: "nginx -s reload", wrapper: true } },
    events: {
      "post-start": [
        { service: "edge", cmd: "nginx -t" },
        { service: "appserver", cmd: "echo a" },
      ],
    },
  }),
];
const D11_NGINX = 'name: app\nrecipe: drupal11\nconfig: {webroot: web, php: "8.3", via: nginx}\n';
const fixtures: readonly Fixture[] = [
  {
    name: "companion settings below a file that turns nginx off",
    recipe: "drupal",
    files: { ".lando.yml": `${D11_NGINX}${EDGE_USES}`, ".lando.local.yml": "config: {via: apache}\n" },
    authored: edgeUses,
  },
  {
    name: "companion settings below a file that turns nginx on",
    recipe: "drupal",
    files: { ".lando.yml": `name: app\n${D11}${EDGE_USES}`, ".lando.local.yml": "config: {via: nginx}\n" },
    authored: edgeUses,
  },
  {
    name: "companion settings in the file that turns nginx on",
    recipe: "drupal",
    files: { ".lando.yml": `name: app\n${D11}`, ".lando.local.yml": `config: {via: nginx}\n${EDGE_USES}` },
    authored: edgeUses,
  },
  {
    name: "companion settings with a middle file that turns nginx off",
    recipe: "drupal",
    files: {
      ".lando.yml": `${D11_NGINX}${EDGE_USES}`,
      ".lando.local.yml": "config: {via: apache}\nservices: {appserver: {xdebug: true}}\n",
      ".lando.user.yml": "config: {via: nginx}\n",
    },
    authored: (options) => [{ services: { appserver: { xdebug: true } } }, ...edgeUses(options)],
  },
  {
    name: "a mapping of dependencies that names the companion",
    recipe: "drupal",
    files: {
      ".lando.yml": `${D11_NGINX}services:
  worker: {type: "node:24", overrides: {depends_on: {appserver_nginx: {condition: service_healthy}, database: {condition: service_started}}}}
`,
    },
    authored: ({ webserver }) => [
      {
        services: { worker: { ...NODE_WORKER, depends_on: { database: { condition: "service_started" } } } },
      },
      when(webserver === "nginx", {
        services: { worker: { depends_on: { edge: { condition: "service_healthy" } } } },
      }),
    ],
  },
  {
    name: "a higher file that removes the companion's settings and moves its task",
    recipe: "drupal",
    files: {
      ".lando.yml": `${D11_NGINX}services: {appserver_nginx: {overrides: {environment: {FOO: bar}}}}
tooling: {reload: {service: appserver_nginx, cmd: nginx -s reload}}
`,
      ".lando.local.yml":
        "services: {appserver_nginx: null}\ntooling: {reload: {service: appserver, cmd: echo hi}}\n",
    },
    authored: () => [{ tooling: { reload: { service: "appserver", cmd: "echo hi", wrapper: true } } }],
  },
  {
    name: "a higher file that changes one companion setting and keeps another",
    recipe: "drupal",
    files: {
      ".lando.yml": `${D11_NGINX}services: {appserver_nginx: {overrides: {environment: {FOO: low, LOW: a}}}}
proxy: {appserver_nginx: [low.lndo.site]}
`,
      ".lando.local.yml": "services: {appserver_nginx: {overrides: {environment: {FOO: high}}}}\n",
    },
    authored: ({ webserver }) => [
      when(webserver === "nginx", {
        services: { edge: { environment: { FOO: "high", LOW: "a" }, routes: [route("low.lndo.site")] } },
      }),
    ],
  },

  {
    name: "untyped overrides, including a variable the testing variant sets",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app\n${D11}services:
  appserver: {xdebug: true, overrides: {environment: {FOO: bar, SIMPLETEST_DB: mine}}}
  database: {portforward: 13306}
`,
    },
    authored: () => [
      {
        services: {
          appserver: { xdebug: true, environment: { FOO: "bar", SIMPLETEST_DB: "mine" } },
          database: { ports: ["13306:3306"] },
        },
      },
    ],
  },
  {
    name: "a typed override",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app\n${D11}services:
  appserver: {type: "php:8.4", via: apache, overrides: {environment: {FOO: bar}}}
`,
    },
    authored: () => [
      { services: { appserver: { type: "php:8.4", via: "apache", environment: { FOO: "bar" } } } },
    ],
  },
  {
    name: "settings below, in and above the file naming the recipe",
    recipe: "drupal",
    files: {
      ".lando.base.yml": "services: {appserver: {overrides: {environment: {LOW: a, SHARED: base}}}}\n",
      ".lando.yml": `name: app\n${D11}tooling: {drush: {description: Mine}}\n`,
      ".lando.local.yml":
        "config: {via: nginx}\nservices:\n  appserver: {xdebug: true, overrides: {environment: {SHARED: local}}}\n  appserver_nginx: {overrides: {environment: {EDGE: b}}}\n",
    },
    authored: ({ webserver }) => [
      {
        services: {
          appserver: { xdebug: true, environment: { LOW: "a", SHARED: "local" } },
          ...when(webserver === "nginx", { edge: { environment: { EDGE: "b" } } }),
        },
        tooling: { drush: { description: "Mine" } },
      },
    ],
  },
  {
    name: "everything that names the nginx companion",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app
recipe: drupal11
config: {webroot: web, php: "8.3", via: nginx}
services:
  appserver_nginx: {overrides: {environment: {FOO: bar}}}
  worker: {type: "node:24", overrides: {depends_on: [database, appserver_nginx]}}
proxy: {appserver_nginx: [mine.lndo.site]}
tooling:
  reload: {service: appserver_nginx, cmd: nginx -s reload}
events: {post-start: [{appserver_nginx: nginx -t}]}
`,
    },
    authored: ({ webserver }) => {
      const nginx = webserver === "nginx";
      return [
        { services: { worker: { ...NODE_WORKER, depends_on: ["database"] } } },
        when(nginx, {
          services: {
            edge: { environment: { FOO: "bar" }, routes: [route("mine.lndo.site")] },
            worker: { depends_on: ["edge"] },
          },
          tooling: { reload: { service: "edge", cmd: "nginx -s reload", wrapper: true } },
          events: { "post-start": [{ service: "edge", cmd: "nginx -t" }] },
        }),
      ];
    },
  },
  {
    name: "a complete service the recipe defines only for testing",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app\n${D11}services:
  chrome: {type: compose, services: {image: "browserless/chrome:1"}}
`,
    },
    authored: () => [{ services: { chrome: override({ type: "compose", image: "browserless/chrome:1" }) } }],
  },
  {
    name: "disabled tasks, including one only a variant defines",
    recipe: "drupal",
    files: { ".lando.yml": `name: app\n${D11}tooling: {composer: false, phpunit: false}\n` },
    authored: () => [{ tooling: { composer: false, phpunit: false } }],
  },
  {
    name: "a change to a task and an event around it that only a variant supplies",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app
recipe: drupal11
config: {webroot: web, php: "8.3", testing: true}
tooling: {phpunit: {description: Mine}}
events: {post-phpunit: [echo done]}
services: {chrome: {overrides: {environment: {FOO: bar}}}}
`,
    },
    authored: ({ testing }) => [
      // Unlike the event it serves, this stays when testing goes.
      { services: { appserver: { environment: { PATH: PHP_PATH } } } },
      when(testing === true, {
        tooling: { phpunit: { description: "Mine" } },
        events: { "post-phpunit": [{ cmd: "echo done" }] },
        services: { chrome: { environment: { FOO: "bar" } } },
      }),
    ],
  },
  {
    name: "a customized service another option value removes",
    recipe: "laravel",
    files: {
      ".lando.yml":
        'name: app\nrecipe: laravel\nconfig: {database: "mariadb:11.4"}\nservices: {database: {portforward: 13306}}\n',
    },
    authored: ({ database }) => [
      when(database !== "sqlite", { services: { database: { ports: ["13306:3306"] } } }),
    ],
  },
  {
    name: "Composer off for a recipe with no option for it",
    recipe: "wordpress",
    files: {
      ".lando.yml":
        "name: app\nrecipe: wordpress\nconfig: {redis: true}\nservices: {appserver: {composer_version: false}, cache: {portforward: 16379}}\n",
    },
    authored: ({ redis }) => [
      MYSQL,
      {
        services: {
          appserver: { composer: false },
          ...when(redis === true, { cache: { ports: ["16379:6379"] } }),
        },
        tooling: { composer: reset(), "create-project": reset() },
      },
    ],
  },
  {
    name: "Composer off through the recipe's own option",
    recipe: "lamp",
    files: {
      ".lando.yml":
        "name: app\nrecipe: lamp\nconfig: {composer_version: false}\ntooling: {hi: {service: appserver, cmd: echo hi}}\n",
    },
    authored: () => [{ tooling: { hi: { service: "appserver", cmd: "echo hi", wrapper: true } } }],
  },
  {
    name: "a recipe switched from the one a lower file names",
    recipe: "wordpress",
    files: {
      ".lando.dist.yml":
        "recipe: lamp\nconfig: {webroot: web}\ntooling: {hi: {service: appserver, cmd: echo hi}}\n",
      ".lando.yml": "name: app\nrecipe: wordpress\nservices: {appserver: {xdebug: true}}\n",
    },
    authored: () => [
      MYSQL,
      {
        services: { appserver: { xdebug: true, webroot: "web" } },
        tooling: { hi: { service: "appserver", cmd: "echo hi", wrapper: true } },
      },
    ],
  },
  {
    name: "config keys the lemp recipe has no option for",
    recipe: "lemp",
    files: {
      ".lando.yml": `name: app
recipe: lemp
config: {webroot: web, database: "mysql:8.0", xdebug: true, config: {php: conf/php.ini, vhosts: conf/site.conf}}
`,
    },
    authored: () => [
      {
        services: {
          appserver: { webroot: "web", xdebug: true, ...OWN_PHP_INI },
          web: { webroot: "web" },
          database: { type: "mysql:8.0" },
        },
      },
    ],
  },
  {
    name: "config keys the wordpress recipe has no option for, in two files",
    recipe: "wordpress",
    files: {
      ".lando.yml": 'name: app\nrecipe: wordpress\nconfig: {database: "mysql:8.0"}\n',
      ".lando.local.yml": "config: {xdebug: true, webroot: web}\n",
    },
    authored: () => [
      { services: { appserver: { xdebug: true, webroot: "web" }, database: { type: "mysql:8.0" } } },
    ],
  },
  {
    name: "a wordpress app moved behind nginx",
    recipe: "wordpress",
    files: { ".lando.yml": "name: app\nrecipe: wordpress\nconfig: {via: nginx}\n" },
    authored: () => {
      const url = '{{ services["appserver-nginx"].url }}';
      return [
        MYSQL,
        {
          services: {
            appserver: {
              via: "fpm",
              allowOverride: reset(),
              port: reset(),
              routes: reset(),
              uploadDirs: reset(),
              environment: { WP_HOME: url },
            },
            "appserver-nginx": {
              type: "nginx",
              backend: "appserver",
              uploadDirs: ["wp-content/uploads"],
              routes: [{ hostname: "{{ app.name }}.{{ router.defaultDomain }}" }],
            },
          },
          tooling: {
            "wp-install": { cmd: ["wp", "core", "install", `--url=${url}`] },
            "wp-replace-url": {
              cmd: ["wp", "search-replace", "{{ args.from }}", url, "--all-tables", "--skip-columns=guid"],
            },
          },
        },
      ];
    },
  },
  {
    name: "config keys the mean recipe has no option for",
    recipe: "mean",
    files: {
      ".lando.yml":
        'name: app\nrecipe: mean\nconfig: {port: 8080, command: npm run dev, database: "mongo:7"}\n',
    },
    authored: () => [
      {
        services: {
          api: { port: 8080, command: "npm run dev", build: NPM_INSTALL },
          database: { type: "mongodb:7" },
        },
      },
    ],
  },
  {
    name: "a mean app that kept every Lando 3 default",
    recipe: "mean",
    files: { ".lando.yml": "name: app\nrecipe: mean\n" },
    authored: () => [MONGO, { services: { api: { port: 80 } } }],
  },
  {
    name: "a mean app with only its own command",
    recipe: "mean",
    files: { ".lando.yml": "name: app\nrecipe: mean\nconfig: {command: npm run dev}\n" },
    authored: () => [MONGO, { services: { api: { port: 80, command: "npm run dev", build: NPM_INSTALL } } }],
  },
  {
    name: "a mean app whose later file sets the command",
    recipe: "mean",
    files: {
      ".lando.yml": "name: app\nrecipe: mean\n",
      ".lando.local.yml": "config: {command: npm run dev}\n",
    },
    authored: () => [MONGO, { services: { api: { port: 80, command: "npm run dev", build: NPM_INSTALL } } }],
  },
  {
    name: "a mean app whose later file sets the port and build",
    recipe: "mean",
    files: {
      ".lando.yml": "name: app\nrecipe: mean\nconfig: {command: yarn dev}\n",
      ".lando.local.yml": "config: {port: 8080, build: [yarn]}\n",
    },
    authored: () => [
      MONGO,
      { services: { api: { port: 8080, command: "yarn dev", build: { prepare: [{ run: "yarn" }] } } } },
    ],
  },
  {
    name: "global Composer packages beside the drupal composer option",
    recipe: "drupal",
    files: {
      ".lando.yml":
        'name: app\nrecipe: drupal11\nconfig: {webroot: web, php: "8.3", composer_version: "2.7.7", composer: {drush/drush: "^13"}}\n',
    },
    authored: ({ composer }) => [composerPackages(composer, { "drush/drush": "^13" })],
  },
  {
    name: "global Composer packages where the composer option can be off",
    recipe: "lamp",
    files: {
      ".lando.yml": 'name: app\nrecipe: lamp\nconfig: {composer: {phpunit/phpunit: "^11"}}\n',
    },
    authored: ({ composer }) => [composerPackages(composer || "2", { "phpunit/phpunit": "^11" })],
  },
  {
    name: "config keys the drupal recipe has no option for, behind nginx",
    recipe: "drupal",
    files: {
      ".lando.yml": `name: app
recipe: drupal11
config: {webroot: web, php: "8.3", via: nginx, xdebug: true, config: {php: conf/php.ini, vhosts: conf/site.conf}}
`,
    },
    authored: () => [{ services: { appserver: { xdebug: true, ...OWN_PHP_INI } } }],
  },
];

/** What Lando 3 ran and Lando 4 would not, for a recipe with MySQL or MariaDB, or for the MEAN one. */
const lando3Defaults = (name: string, app: Mapping): Mapping => {
  const { database } = mapping(app.services);
  const [task, cmd] = name === "mean" ? ["yarn", "npx --yes yarn"] : ["php", "php"];
  return {
    services: {
      ...when(database !== undefined, {
        database:
          name === "mean"
            ? { ports: ["27017"] }
            : { ports: ["3306"], creds: { user: name, password: name, database: name } },
      }),
    },
    // The other recipes have the task in Lando 4 too.
    ...when(["mean", "laravel", "symfony", "wordpress"].includes(name) || name.startsWith("drupal"), {
      tooling: { [task]: { cmd, service: name === "mean" ? "api" : "appserver", wrapper: true } },
    }),
  };
};

/** The PATH of each service the app's own tasks, events, hooks and command run in. */
const commandPaths = (app: Mapping, authored: readonly Mapping[]): Mapping => {
  const own = JSON.stringify(authored.map(({ tooling, events }) => [tooling, events]));
  const services = Object.entries(mapping(app.services)).flatMap(([name, value]) => {
    const { type } = mapping(value);
    const path = /^php\b/u.test(String(type))
      ? PHP_PATH
      : /^node\b/u.test(String(type))
        ? NODE_PATH
        : undefined;
    const runs =
      own.includes(`"service":"${name}"`) ||
      authored.some((entry) => {
        const { build, command } = mapping(mapping(entry.services)[name]);
        return build !== undefined || command !== undefined;
      });
    return path !== undefined && runs ? [[name, { environment: { PATH: path } }]] : [];
  });
  return { services: Object.fromEntries(services) };
};

/** Change every option in the converted files and compare the loaded app with the recipe plus hand-written settings. */
const expectFollowsOptions = async (
  outputs: readonly ConfigTranslateOutput[],
  { recipe, authored, texts }: Pick<Fixture, "recipe" | "authored"> & { readonly texts: readonly string[] },
) => {
  const named = texts.flatMap((text) => [...text.matchAll(/^recipe: (\S+)$/gmu)]).at(-1)?.[1];
  if (named === undefined) throw new Error("Expected a fixture that names a recipe.");
  const factory = ports.decomposers.get(recipe);
  if (factory === undefined) throw new Error(`Missing the ${recipe} recipe.`);
  const decomposer = factory({ redactor: ports.redactor });
  const declared = ports.recipeOptions.get(recipe)?.optionTypes ?? {};
  const current: Options = Object.fromEntries(
    outputs
      .flatMap(({ fragment }) => Object.entries(optionsOf(fragment)))
      .filter(([key]) => Object.hasOwn(declared, key)),
  );
  const app = await load(edited(outputs, {}));
  expect(app).toMatchObject({ recipe: { id: recipe } });
  for (const changed of alternatives(outputs)) {
    const options = { ...current, ...changed };
    const generated = Effect.runSync(
      decomposer.decompose({ producer: decomposer.producer, options, secrets: {} }),
    );
    const selected = Result.getOrThrow(selectRecipeVariants(generated.fragment, options));
    // The app exists, so the recipe's step that creates one is gone. Only Drupal's PHP service has one.
    const { appserver, ...others } = mapping(selected.services);
    const { build: _creation, ...existing } = mapping(appserver);
    const services = appserver === undefined ? others : { ...others, appserver: existing };
    const base = { name: "app", ...selected, services, recipe: generated.provenance };
    const settings = authored(options);
    const whole = mergeLandofiles([base, ...settings]);
    const paths = commandPaths(mapping(whole), settings);
    const expected = mergeLandofiles([base, lando3Defaults(named, base), paths, ...settings]);
    expect({ changed, app: await load(edited(outputs, changed)) }).toEqual({
      changed,
      app: await load({ ".lando.yml": Result.getOrThrow(emitConverted(expected)) }),
    });
  }
};

test.each(fixtures)("$name survives every recipe option", async ({ files, ...fixture }) => {
  const outputs = await convert(legacy(files));
  if (outputs === undefined) throw new Error("Expected the fixture to convert.");
  await expectFollowsOptions(outputs, { ...fixture, texts: Object.values(files) });
});

interface LayerFixture extends Fixture {
  /** The Lando 3 file converted after `files`, which are already Lando 4. */
  readonly local: string;
  /** Variants the owner added to the converted `.lando.yml`. */
  readonly added?: readonly { readonly when: string; readonly config: Mapping }[];
}

const NGINX = 'name: app\nrecipe: drupal11\nconfig: {webroot: web, php: "8.3", via: nginx}\n';
const TESTING = 'name: app\nrecipe: drupal11\nconfig: {webroot: web, php: "8.3", testing: true}\n';
const layerFixtures: readonly LayerFixture[] = [
  {
    name: "everything that names the nginx companion",
    recipe: "drupal",
    files: { ".lando.yml": NGINX },
    local: `services:
  appserver: {xdebug: true}
  appserver_nginx: {overrides: {environment: {FOO: bar}, ports: ["8080:80"]}}
  worker: {type: "node:24", overrides: {depends_on: [database, appserver_nginx]}}
proxy: {appserver_nginx: [mine.lndo.site]}
tooling: {reload: {service: appserver_nginx, cmd: nginx -s reload}}
events: {post-start: [{appserver_nginx: nginx -t}]}
`,
    authored: ({ webserver }) => [
      {
        services: { appserver: { xdebug: true }, worker: { ...NODE_WORKER, depends_on: ["database"] } },
      },
      when(webserver === "nginx", {
        services: {
          edge: { environment: { FOO: "bar" }, ports: ["8080:80"], routes: [route("mine.lndo.site")] },
          worker: { depends_on: ["edge"] },
        },
        tooling: { reload: { service: "edge", cmd: "nginx -s reload", wrapper: true } },
        events: { "post-start": [{ service: "edge", cmd: "nginx -t" }] },
      }),
    ],
  },
  {
    name: "a companion the same file turns on",
    recipe: "drupal",
    files: { ".lando.yml": `name: app\n${D11}` },
    local: "config: {via: nginx}\nservices: {appserver_nginx: {overrides: {environment: {FOO: bar}}}}\n",
    authored: ({ webserver }) => [
      when(webserver === "nginx", { services: { edge: { environment: { FOO: "bar" } } } }),
    ],
  },
  {
    name: "a companion both files customize",
    recipe: "drupal",
    files: {
      ".lando.yml": `${NGINX}services: {appserver_nginx: {overrides: {environment: {FOO: low, LOW: a}}}}\nproxy: {appserver_nginx: [low.lndo.site]}\n`,
    },
    local:
      "services: {appserver_nginx: {overrides: {environment: {FOO: high}}}}\nproxy: {appserver_nginx: [high.lndo.site]}\n",
    authored: ({ webserver }) => [
      when(webserver === "nginx", {
        services: {
          edge: {
            environment: { FOO: "high", LOW: "a" },
            routes: [route("low.lndo.site"), route("high.lndo.site")],
          },
        },
      }),
    ],
  },
  {
    name: "changes to a task, an event and a service only testing defines",
    recipe: "drupal",
    files: { ".lando.yml": TESTING },
    local: `tooling: {phpunit: {description: Mine}}
events: {post-phpunit: [echo done]}
services: {chrome: {overrides: {environment: {FOO: bar}}}}
`,
    authored: ({ testing }) => [
      // Unlike the event it serves, this stays when testing goes.
      { services: { appserver: { environment: { PATH: PHP_PATH } } } },
      when(testing === true, {
        tooling: { phpunit: { description: "Mine" } },
        events: { "post-phpunit": [{ cmd: "echo done" }] },
        services: { chrome: { environment: { FOO: "bar" } } },
      }),
    ],
  },
  {
    name: "a disabled task only testing defines",
    recipe: "drupal",
    files: { ".lando.yml": TESTING },
    local: "tooling: {phpunit: false}\n",
    authored: () => [{ tooling: { phpunit: false } }],
  },
  {
    name: "a complete service written while the recipe's own is on",
    recipe: "drupal",
    files: { ".lando.yml": TESTING },
    local: 'services: {chrome: {type: compose, services: {image: "browserless/chrome:1"}}}\n',
    authored: () => [{ services: { chrome: { type: "compose", image: "browserless/chrome:1" } } }],
  },
  {
    name: "a complete service written while the recipe's own is off",
    recipe: "drupal",
    files: { ".lando.yml": `name: app\n${D11}` },
    local: 'services: {chrome: {type: compose, services: {image: "browserless/chrome:1"}}}\n',
    authored: () => [{ services: { chrome: override({ type: "compose", image: "browserless/chrome:1" }) } }],
  },
  {
    name: "a service from a variant the owner added",
    recipe: "drupal",
    files: { ".lando.yml": NGINX },
    added: [{ when: '{{ eq(recipe.php, "8.3") }}', config: { services: { mail: { type: "mailpit" } } } }],
    local: "services: {mail: {overrides: {environment: {FOO: bar}}}}\nproxy: {mail: [mail.lndo.site]}\n",
    authored: ({ php }) => [
      when(php === "8.3", {
        services: {
          mail: { type: "mailpit", environment: { FOO: "bar" }, routes: [route("mail.lndo.site")] },
        },
      }),
    ],
  },
  {
    name: "a database other option values remove",
    recipe: "laravel",
    files: { ".lando.yml": 'name: app\nrecipe: laravel\nconfig: {database: "mariadb:11.4"}\n' },
    local: "services: {database: {portforward: 13306}}\n",
    authored: ({ database }) => [
      when(database !== "sqlite", { services: { database: { ports: ["13306:3306"] } } }),
    ],
  },
  {
    name: "a cache over two established files",
    recipe: "wordpress",
    files: {
      ".lando.dist.yml": "recipe: wordpress\n",
      ".lando.yml": "name: app\nconfig: {redis: true}\nservices: {appserver: {xdebug: true}}\n",
    },
    local: "services: {cache: {portforward: 16379}}\n",
    authored: ({ redis }) => [
      MYSQL,
      { services: { appserver: { xdebug: true } } },
      when(redis === true, { services: { cache: { ports: ["16379:6379"] } } }),
    ],
  },
  {
    name: "a file with only config over lemp",
    recipe: "lemp",
    files: { ".lando.yml": "name: app\nrecipe: lemp\n" },
    local: 'config: {webroot: web, database: "mysql:8.0", xdebug: true, config: {vhosts: conf/site.conf}}\n',
    authored: () => [
      {
        services: {
          appserver: { webroot: "web", xdebug: true },
          web: { webroot: "web" },
          database: { type: "mysql:8.0" },
        },
      },
    ],
  },
  {
    name: "a file with only config over drupal behind nginx",
    recipe: "drupal",
    files: { ".lando.yml": NGINX },
    local: "config: {xdebug: true, config: {php: conf/php.ini, vhosts: conf/site.conf}}\n",
    authored: () => [{ services: { appserver: { xdebug: true, ...OWN_PHP_INI } } }],
  },
  {
    name: "a file with only config over mean",
    recipe: "mean",
    files: { ".lando.yml": "name: app\nrecipe: mean\n" },
    local: "config: {port: 8080, command: npm run dev}\n",
    authored: () => [MONGO, { services: { api: { port: 8080, command: "npm run dev" } } }],
  },
  {
    name: "a file with only Composer packages over lamp",
    recipe: "lamp",
    files: { ".lando.yml": 'name: app\nrecipe: lamp\nconfig: {composer_version: "2.7.7"}\n' },
    local: 'config: {composer: {phpunit/phpunit: "^11"}}\n',
    authored: ({ composer }) => [composerPackages(composer || "2", { "phpunit/phpunit": "^11" })],
  },
];

test.each(layerFixtures)(
  "$name survives every recipe option when converted later",
  async ({ files, local, added, ...fixture }) => {
    const converted = await convert(legacy(files));
    if (converted === undefined) throw new Error("Expected the established files to convert.");
    const established = converted.map((output) =>
      output.targetLayer !== "canonical" || added === undefined || !isPlainRecord(output.fragment)
        ? output
        : {
            ...output,
            fragment: {
              ...output.fragment,
              variants: [
                ...(Array.isArray(output.fragment.variants) ? output.fragment.variants : []),
                ...added,
              ],
            },
          },
    );
    const outputs = await convert({
      ...legacy({ ...edited(established, {}), ".lando.local.yml": local }),
      // Naming the file, as `--file` does, converts one that Lando 4 can read as it is.
      mode: "single-layer",
      selectedSourceIds: [ConfigTranslateSourceId.make(".lando.local.yml")],
      currentLowerV4Fragments: established.map(({ targetLayer, fragment }) => ({
        layerId: targetLayer,
        fragment,
      })),
    });
    if (outputs === undefined) throw new Error("Expected the later file to convert.");
    expect(outputs.map(({ targetLayer }) => targetLayer)).toEqual(["local"]);
    await expectFollowsOptions([...established, ...outputs], {
      ...fixture,
      texts: [...Object.values(files), local],
    });
  },
);

test("a task's own env joins the env that reads the moved URL", async () => {
  const wordpress = ports.decomposers.get("wordpress");
  if (wordpress === undefined) throw new Error("Missing the wordpress recipe.");
  const withEnv: RecipeDecomposerFactory = (recipePorts) => {
    const decomposer = wordpress(recipePorts);
    return {
      ...decomposer,
      decompose: (input) =>
        decomposer.decompose(input).pipe(
          Effect.map((result) => ({
            ...result,
            fragment: {
              ...mapping(result.fragment),
              tooling: {
                ...mapping(mapping(result.fragment).tooling),
                probe: { cmd: "probe", service: "appserver", env: { SITE: "{{ services.appserver.url }}" } },
              },
            },
          })),
        ),
    };
  };
  const outputs = await convert(
    legacy({
      ".lando.yml":
        "name: app\nrecipe: wordpress\nservices: {appserver: {via: nginx}}\ntooling: {probe: {env: {MINE: a}}}\n",
    }),
    new Map([...ports.decomposers, ["wordpress", withEnv]]),
  );
  if (outputs === undefined) throw new Error("Expected the app to convert.");
  expect(await load(edited(outputs, {}))).toHaveProperty("tooling.probe.env", {
    MINE: "a",
    SITE: '{{ services["appserver-nginx"].url }}',
  });
});
