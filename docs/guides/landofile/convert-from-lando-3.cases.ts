import { expect } from "bun:test";
import { join } from "node:path";
import { emitLandofileYamlEither, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  appendOfferedExtension,
  composerRequirementsReview,
} from "./convert-from-lando-3-php-case-support.ts";

const preview = "lando app:config:translate --from lando3 --format=json";
const writeLocal = `${preview} --file .lando.local.yml --write`;

const disabledComposerEvent =
  (settings: string, overlay = false): GuideCase["run"] =>
  (context) =>
    Effect.gen(function* () {
      const recipe = "name: legacy-wordpress\nrecipe: wordpress\n";
      const event = "events:\n  post-composer:\n    - echo done\n";
      yield* Effect.promise(() =>
        Bun.write(join(context.testDir, ".lando.yml"), overlay ? recipe : recipe + settings + event),
      );
      if (overlay)
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.local.yml"), settings + event));
      const written = yield* context.runCli(`${preview} --write`);
      expect(written.exitCode, written.stdout).toBe(0);
      const lint = yield* context.runCli("lando app:config:lint --format=json");
      expect(lint.exitCode, lint.stdout).toBe(0);
      expect(JSON.parse(lint.stdout).result.valid).toBe(true);
      expect(JSON.parse(written.stdout).result.diagnostics).toContainEqual(
        expect.objectContaining({
          kind: "dropped",
          keyPath: ["events", "post-composer"],
        }),
      );
    });

const recipeComposerOff = disabledComposerEvent("config: {composer_version: false}\n");
const serviceComposerOff = disabledComposerEvent(
  'services: {appserver: {type: "php:8.4", composer_version: false}}\n',
);
const layeredComposerOff = disabledComposerEvent(
  'services: {appserver: {type: "php:8.4", composer_version: false}}\n',
  true,
);

const convertDatabasePort =
  (style: "live" | "static"): GuideCase["run"] =>
  (context) =>
    Effect.gen(function* () {
      if (style === "static")
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: static-port\nrecipe: drupal\n"),
        );
      const base = yield* context.runCli(
        style === "live" ? "lando init . --recipe drupal --name=live-port --yes" : `${preview} --write`,
      );
      expect(base.exitCode, base.stdout + base.stderr).toBe(0);
      const local = Bun.file(join(context.testDir, ".lando.local.yml"));
      yield* Effect.promise(() => Bun.write(local, "services:\n  database:\n    portforward: 3307\n"));
      const converted = yield* context.runCli(writeLocal);
      expect(converted.exitCode, converted.stdout).toBe(0);
      expect(Bun.YAML.parse(yield* Effect.promise(() => local.text()))).toEqual({
        services: { database: { ports: ["3307:3306"] } },
      });
    });

export const cases: readonly GuideCase[] = [
  {
    id: "convert-environment-layers",
    reason: "Reload each translated prefix: a legacy list replaces a map, then the next list adds entries.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = join(context.testDir, ".lando.yml");
        const local = join(context.testDir, ".lando.local.yml");
        const user = join(context.testDir, ".lando.user.yml");
        yield* Effect.promise(async () => {
          await Bun.write(
            canonical,
            'name: layers\nservices:\n  web:\n    type: node:22\n    environment: {A: "1", WIN: old}\n',
          );
          await Bun.write(local, "services:\n  web:\n    environment: [B=2, WIN=local]\n");
          await Bun.write(user, "services:\n  web:\n    environment: [C=3, WIN=user]\n");
        });
        const converted = yield* context.runCli(`${preview} --write`);
        expect(converted.exitCode, converted.stdout).toBe(0);
        const check = Effect.fnUntraced(function* (expected: Record<string, string>) {
          const config = yield* context.runCli("lando app:config get services.web.environment --format=json");
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.value).toEqual(expected);
        });
        yield* check({ B: "2", C: "3", WIN: "user" });
        yield* Effect.promise(() => Bun.write(user, "{}\n"));
        yield* check({ B: "2", WIN: "local" });
        yield* Effect.promise(() => Bun.write(local, "{}\n"));
        yield* check({ A: "1", WIN: "old" });
      }),
  },
  {
    id: "reserved-app-name-blocks-write",
    reason: "A Lando 3 app whose name Lando 4 reserves gets a usable name before anything is written.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const write = (name: string) =>
          Effect.promise(() => Bun.write(file, `name: ${name}\nrecipe: lamp\n`));
        for (const [name, remediation] of [
          ["Scratch Old Facade", "name: old-facade"],
          ["global", "Change the app name"],
        ] as const) {
          yield* write(name);
          const blocked = expect.objectContaining({
            kind: "unsupported",
            sourceId: ".lando.yml",
            keyPath: ["name"],
            remediation: expect.stringContaining(remediation),
          });
          const shown = yield* context.runCli(preview);
          expect(JSON.parse(shown.stdout).result.diagnostics).toContainEqual(blocked);
          const refused = yield* context.runCli(`${preview} --write`);
          expect(refused.exitCode).toBe(1);
          expect(JSON.parse(refused.stdout).error).toMatchObject({
            _tag: "ConfigTranslateError",
            diagnostics: expect.arrayContaining([blocked]),
          });
          expect(yield* Effect.promise(() => file.text())).toBe(`name: ${name}\nrecipe: lamp\n`);
        }
        yield* write("old-facade");
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode, written.stdout).toBe(0);
      }),
  },
  {
    id: "reserved-app-name-judges-every-layer",
    reason: "Converting one layer checks the name the whole app ends up with.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const write = (file: string, content: string) =>
          Effect.promise(() => Bun.write(join(context.testDir, file), content));
        const convert = `${preview} --file .lando.yml --write`;
        yield* write(".lando.yml", "name: shop\nrecipe: lamp\n");
        yield* write(".lando.local.yml", "name: global\n");
        const refused = yield* context.runCli(convert);
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(JSON.parse(refused.stdout).error.diagnostics).toContainEqual(
          expect.objectContaining({ kind: "unsupported", sourceId: ".lando.local.yml", keyPath: ["name"] }),
        );
        yield* write(".lando.yml", "name: global\nrecipe: lamp\n");
        yield* write(".lando.local.yml", "name: shop\n");
        const written = yield* context.runCli(convert);
        expect(written.exitCode, written.stdout).toBe(0);
      }),
  },
  {
    id: "laravel-queue-worker",
    reason: "The converted Laravel worker runs the queue command with the appserver's PHP and environment.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: legacy-queue
recipe: laravel
config:
  php: "8.3"
  database: mariadb:11.4
  cache: redis
  worker: true
`,
          ),
        );
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode, written.stdout).toBe(0);
        const edit = yield* context.runCli(
          "lando app:config:set services.appserver.environment.SHARED_WORKER_SETTING expected",
        );
        expect(edit.exitCode, edit.stdout + edit.stderr).toBe(0);
        const info = yield* context.runCli("lando info --create-config --format=json");
        expect(info.exitCode, info.stdout).toBe(0);
        const { services } = JSON.parse(info.stdout).result;
        expect(services).toContainEqual(expect.objectContaining({ service: "cache", type: "redis" }));
        const worker = services.find(({ service }: { service: string }) => service === "worker");
        expect(worker).toMatchObject({ type: "php:8.3", routes: [] });
        expect(worker.createConfig.entrypoint.at(-1)).toBe("php artisan queue:work");
        for (const name of ["DB_PASSWORD", "SHARED_WORKER_SETTING"]) {
          expect(worker.createConfig.environment).toContainEqual(expect.objectContaining({ name }));
        }
      }),
  },
  {
    id: "convert-live-recipe-option",
    reason: "Changing the webserver selects a live variant without copying its services into the local file.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe drupal --name=live-convert --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        yield* Effect.promise(() => Bun.write(local, "config:\n  via: nginx\n"));
        const converted = yield* context.runCli(writeLocal);
        expect(converted.exitCode, converted.stdout).toBe(0);
        const text = yield* Effect.promise(() => local.text());
        expect(Bun.YAML.parse(text)).toEqual({ recipe: { options: { webserver: "nginx" } } });
        const nginx = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(nginx.stdout).result.landofile.services).toHaveProperty("edge.type", "nginx");
        yield* Effect.promise(() => Bun.write(local, text.replace("webserver: nginx", "webserver: apache")));
        const apache = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(apache.stdout).result.landofile.services).not.toHaveProperty("edge");
      }),
  },
  {
    id: "convert-live-recipe-tooling",
    reason: "An active live variant supplies tooling to a converted task event.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli(
          "lando init . --recipe drupal --name=live-testing --yes --answer=testing=true",
        );
        expect(init.exitCode, init.stderr).toBe(0);
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.local.yml"), "events:\n  post-phpunit:\n    - echo done\n"),
        );
        const converted = yield* context.runCli(writeLocal);
        expect(converted.exitCode, converted.stdout).toBe(0);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(config.stdout).result.landofile.events).toHaveProperty("post-phpunit");
      }),
  },
  {
    id: "convert-live-recipe-portforward",
    reason: "A live recipe database option supplies a catalog port without pinning the type.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) => convertDatabasePort("live")(context),
  },
  {
    id: "convert-static-recipe-portforward",
    reason: "A static recipe's database type expression still supplies its catalog port.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) => convertDatabasePort("static")(context),
  },
  {
    id: "refuse-live-recipe-switch",
    reason: "A local conversion cannot replace a live recipe whose lower variants would still run.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe drupal --name=keep-drupal --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        yield* Effect.promise(() => Bun.write(local, "recipe: wordpress\n"));
        const converted = yield* context.runCli(writeLocal);
        expect(converted.exitCode).toBe(1);
        expect(JSON.parse(converted.stdout).error).toMatchObject({
          _tag: "ConfigTranslateError",
          message: expect.stringMatching(/^\.lando\.local\.yml:1: .*from the drupal recipe to wordpress\./),
          remediation: expect.stringContaining("lando init --recipe wordpress"),
        });
        expect(yield* Effect.promise(() => local.text())).toBe("recipe: wordpress\n");
      }),
  },
  {
    id: "lint-static-recipe-switch",
    reason: "Reset recipe options in the converted local layer do not produce obsolete lint warnings.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: old-lamp\nrecipe: lamp\n"),
        );
        const base = yield* context.runCli(`${preview} --write`);
        expect(base.exitCode, base.stdout).toBe(0);
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.local.yml"), "recipe: lemp\n"));
        const switched = yield* context.runCli(writeLocal);
        expect(switched.exitCode, switched.stdout).toBe(0);
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        expect(
          JSON.parse(lint.stdout).result.violations.filter(
            ({ rule }: { readonly rule: string }) => rule === "landofile.recipe-option",
          ),
        ).toEqual([]);
      }),
  },
  {
    id: "convert-second-file-with-edits",
    reason: "Changing the PHP recipe answer must preserve both established additions.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(canonical, 'name: a\nrecipe: wordpress\nconfig:\n  php: "8.3"\n'),
        );
        const first = yield* context.runCli(`${preview} --write`);
        expect(first.exitCode, first.stdout).toBe(0);
        const generated = Bun.YAML.parse(yield* Effect.promise(() => canonical.text()));
        if (!isPlainRecord(generated)) throw new Error("Expected a mapping in the converted Landofile.");
        const edited = emitLandofileYamlEither(
          mergeLandofiles([
            generated,
            {
              services: { extra: { type: "redis" } },
              tooling: { mine: { service: "appserver", cmd: "ls" } },
            },
          ]),
        );
        if (edited._tag === "Failure") throw edited.failure;
        yield* Effect.promise(() => Bun.write(canonical, edited.success));
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        yield* Effect.promise(() => Bun.write(local, 'config:\n  php: "8.4"\n'));
        const second = yield* context.runCli(`${preview} --file .lando.local.yml --write`);
        expect(second.exitCode, second.stdout).toBe(0);
        expect(Bun.YAML.parse(yield* Effect.promise(() => local.text()))).toEqual({
          recipe: { options: { php: "8.4" } },
        });
        expect(yield* Effect.promise(() => canonical.text())).toBe(edited.success);
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(JSON.parse(lint.stdout).result.valid).toBe(true);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(config.stdout).result.landofile).toMatchObject({
          services: { appserver: { type: "php:8.4" }, extra: { type: "redis" } },
          tooling: { mine: { cmd: "ls" } },
        });
      }),
  },
  {
    id: "convert-over-options-only-layer",
    reason: "A hand-written options-only layer remains valid context for another conversion.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() => Bun.write(canonical, "name: a\nrecipe: lamp\n"));
        const first = yield* context.runCli(`${preview} --write`);
        expect(first.exitCode, first.stdout).toBe(0);
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        const overlay = 'recipe:\n  options:\n    php: "8.3"\n';
        yield* Effect.promise(() => Bun.write(local, overlay));
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.user.yml"), "config:\n  webroot: public\n"),
        );
        const converted = yield* context.runCli(`${preview} --file .lando.user.yml --write`);
        expect(converted.exitCode, converted.stdout).toBe(0);
        expect(yield* Effect.promise(() => local.text())).toBe(overlay);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(config.stdout).result.landofile.services.appserver).toMatchObject({
          type: "php:8.3",
          webroot: "public",
        });
      }),
  },
  {
    id: "convert-event-with-established-tools",
    reason: "Task events in a shared layer cannot depend on tooling from a higher layer.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            canonical,
            "name: a\nrecipe: wordpress\ntooling:\n  mine:\n    service: appserver\n    cmd: ls\n",
          ),
        );
        const first = yield* context.runCli(`${preview} --write`);
        expect(first.exitCode, first.stdout).toBe(0);
        const higher = Bun.file(join(context.testDir, ".lando.user.yml"));
        const personal = "tooling:\n  personal:\n    service: appserver\n    cmd: ls\n";
        yield* Effect.promise(() => Bun.write(higher, personal));
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.local.yml"),
            'config:\n  php: "8.3"\nevents:\n  post-mine:\n    - echo mine\n  post-personal:\n    - echo personal\n',
          ),
        );
        const converted = yield* context.runCli(`${preview} --file .lando.local.yml --write`);
        expect(converted.exitCode, converted.stdout).toBe(0);
        expect(yield* Effect.promise(() => higher.text())).toBe(personal);
        const app = yield* context.runCli("lando app:config --format=json");
        const events = JSON.parse(app.stdout).result.landofile.events;
        expect(events).toHaveProperty("post-mine");
        expect(events).not.toHaveProperty("post-personal");
        expect(JSON.parse(converted.stdout).result.diagnostics).toContainEqual(
          expect.objectContaining({ kind: "dropped", keyPath: ["events", "post-personal"] }),
        );
      }),
  },
  {
    id: "recipe-disabled-composer-event",
    reason: "Drop a Composer event when the recipe turns Composer off.",
    tags: ["translate"],
    layer: "scenario",
    run: recipeComposerOff,
  },
  {
    id: "service-disabled-composer-event",
    reason: "Drop a Composer event when the appserver turns Composer off.",
    tags: ["translate"],
    layer: "scenario",
    run: serviceComposerOff,
  },
  {
    id: "overlay-disabled-composer-event",
    reason: "Only tooling available in the current layer can keep a Composer event.",
    tags: ["translate"],
    layer: "scenario",
    run: layeredComposerOff,
  },
  {
    id: "composer-one-blocks-recipe-write",
    reason: "A PHP recipe without a Composer option must not silently accept Composer 1.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const source = "name: legacy-wordpress\nrecipe: wordpress\nconfig:\n  composer_version: 1\n";
        yield* Effect.promise(() => Bun.write(file, source));
        const opened = yield* context.runCli(preview);
        expect(opened.exitCode, opened.stdout).toBe(0);
        expect(JSON.parse(opened.stdout).result).toMatchObject({
          targets: [],
          diagnostics: expect.arrayContaining([
            expect.objectContaining({
              kind: "unsupported",
              keyPath: ["config", "composer_version"],
              span: expect.objectContaining({ start: { line: 4, column: 3 } }),
            }),
          ]),
        });
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode).toBe(1);
        expect(yield* Effect.promise(() => file.text())).toBe(source);
      }),
  },
  {
    id: "convert-mean-node-versions",
    reason: "The converter uses the shipped MEAN recipe choices and emits the requested Node service.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const node of ["24", "26"]) {
          yield* Effect.promise(() =>
            Bun.write(
              join(context.testDir, ".lando.yml"),
              `name: legacy-mean\nrecipe: mean\nconfig:\n  node: ${node}\n`,
            ),
          );
          const written = yield* context.runCli(`${preview} --write`);
          expect(written.exitCode, written.stdout).toBe(0);
          const config = yield* context.runCli("lando app:config --format=json");
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.landofile).toMatchObject({
            recipe: { options: { node } },
            services: { api: { type: `node:${node}` } },
          });
        }
      }),
  },
  {
    id: "convert-keeps-authored-layout",
    reason:
      "The page tells readers their comments survive. Secrets in comments must stay out of previews, and later edits must not lose the layout.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const readFile = Effect.promise(() => file.text());
        const succeed = (command: string) =>
          Effect.map(context.runCli(command), (result) => {
            expect(result.exitCode, result.stdout + result.stderr).toBe(0);
            return result.stdout;
          });
        yield* Effect.promise(() =>
          Bun.write(
            file,
            `# Orchard shop. DB_PASSWORD: prosesecret
# API_TOKEN: colonsecret

services:
  # the site
  worker:
    type: php:8.3 # password=inlinesecret
    # API_TOKEN=equalsecret
    build:
      - composer install # vendor

tooling:
  reset:
    service: worker
    cmd: | # careful
      echo one

      echo two
name: orchard
`,
          ),
        );
        const secrets = /(?:colon|equal|inline|prose)secret/u;
        const json = yield* succeed(preview);
        const human = yield* succeed("lando app:config:translate --from lando3");
        for (const shown of [json, human]) {
          expect(shown).toContain("API_TOKEN");
          expect(shown).not.toMatch(secrets);
        }

        expect(yield* succeed(`${preview} --write`)).not.toMatch(secrets);
        const written = yield* readFile;
        expect(Bun.YAML.parse(JSON.parse(json).result.content)).toEqual(Bun.YAML.parse(written));
        expect(written.slice(written.indexOf("\n") + 1)).toBe(`# Orchard shop. DB_PASSWORD: prosesecret
# API_TOKEN: colonsecret

services:
  # the site
  worker:
    type: php:8.3 # password=inlinesecret
    # API_TOKEN=equalsecret
    build:
      prepare:
        - run: "composer install" # vendor

tooling:
  reset:
    service: worker
    wrapper: true
    cmd: | # careful
      echo one

      echo two
name: orchard
`);

        yield* succeed("lando app:config:translate --from lando4 --format=json --write");
        expect(yield* readFile).toBe(written);
        expect(JSON.parse(yield* succeed("lando app:config:lint --format=json")).result.valid).toBe(true);
        yield* succeed("lando app:config set tooling.reset.description Reset");
        yield* succeed("lando app:config unset services.worker.build");
        const edited = yield* readFile;
        for (const kept of ["# Orchard shop", "# the site", "# password=inlinesecret", "cmd: | # careful"])
          expect(edited).toContain(kept);
        expect(Bun.YAML.parse(edited)).toMatchObject({
          services: { worker: { type: "php:8.3" } },
          tooling: { reset: { cmd: "echo one\n\necho two\n", description: "Reset" } },
        });
      }),
  },
  {
    id: "convert-comments-example",
    reason: "The page shows a file before and after conversion. Readers compare theirs with it line by line.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const page = yield* Effect.promise(() =>
          Bun.file(join(import.meta.dir, "convert-from-lando-3.mdx")).text(),
        );
        const [before, after] = [
          ...page.matchAll(/^```yaml.*\n# .*\n(# The orchard shop\n[^`]*)^```$/gmu),
        ].map(([, example]) => example);
        if (before === undefined || after === undefined) throw new Error("The page lost its example.");
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() => Bun.write(file, before));
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode, written.stderr).toBe(0);
        const content = yield* Effect.promise(() => Bun.file(file).text());
        expect(content.slice(content.indexOf("\n") + 1)).toBe(after);
      }),
  },
  {
    id: "php-extension-review-append-selector",
    reason: "Appending with the selector a review names must keep redis and every other setting.",
    tags: ["translate", "php"],
    layer: "scenario",
    run: appendOfferedExtension,
  },
  {
    id: "php-extension-review-composer-requirements",
    reason: "Only require ext-* names from a readable composer.json reach a review, never the files.",
    tags: ["translate", "php"],
    layer: "scenario",
    run: composerRequirementsReview,
  },
];
