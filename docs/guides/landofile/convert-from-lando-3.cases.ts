import { expect } from "bun:test";
import { join } from "node:path";
import { emitLandofileYamlEither, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import {
  appendOfferedExtension,
  composerRequirementsReview,
  restorePhpExtensionsInSelectedLayer,
  restoreStockPhpExtensions,
} from "./convert-from-lando-3-php-case-support.ts";

const preview = "lando app:config:translate --from lando3 --format=json";
const write = `${preview} --write`;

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
      const written = yield* context.runCli(write);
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
  (style: "init" | "converted"): GuideCase["run"] =>
  (context) =>
    Effect.gen(function* () {
      if (style === "converted")
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: converted-port\nrecipe: drupal\n"),
        );
      const base = yield* context.runCli(
        style === "init" ? "lando init . --recipe drupal --name=live-port --yes" : write,
      );
      expect(base.exitCode, base.stdout + base.stderr).toBe(0);
      const local = Bun.file(join(context.testDir, ".lando.local.yml"));
      yield* Effect.promise(() => Bun.write(local, "services:\n  database:\n    portforward: 3307\n"));
      const converted = yield* context.runCli(write);
      expect(converted.exitCode, converted.stdout).toBe(0);
      expect(Bun.YAML.parse(yield* Effect.promise(() => local.text()))).toEqual({
        services: { database: { ports: ["3307:3306"] } },
      });
    });

const legacyServiceOverlay =
  "services:\n  appserver:\n    overrides:\n      environment:\n        A: local\n";
const legacyOverlays = [
  legacyServiceOverlay,
  "services:\n  appserver: {xdebug: true, overrides: {environment: {A: b}}}\n",
  "config: {xdebug: true}\n",
  "config:\n  xdebug: true\n",
] as const;

const diagnoseLegacyLayer =
  (style: "init" | "converted"): GuideCase["run"] =>
  (context) =>
    Effect.gen(function* () {
      const canonical = join(context.testDir, ".lando.yml");
      if (style === "converted")
        yield* Effect.promise(() => Bun.write(canonical, "name: mixed\nrecipe: drupal\nconfig: {}\n"));
      const created = yield* context.runCli(
        style === "init" ? "lando init . --recipe drupal --name=mixed --yes" : write,
      );
      expect(created.exitCode, created.stdout + created.stderr).toBe(0);
      const conflictingLayer = join(context.testDir, ".lando.local.yml");
      const tag = "LandofileDialectMixError";
      const message = `.lando.local.yml is written for Lando 3, but ${canonical} is already Lando 4. Convert .lando.local.yml before using this app.`;
      const remediation =
        "Run `lando app:config:translate --from lando3 --write`. Leave out --write to preview the result first.";
      for (const content of style === "init" ? legacyOverlays : [legacyServiceOverlay]) {
        yield* Effect.promise(() => Bun.write(conflictingLayer, content));
        for (const command of ["start", "app:config", "app:config:lint"]) {
          const text = yield* context.runCli(`lando ${command} --renderer=plain`);
          const output = text.stdout + text.stderr;
          expect(text.exitCode, output).toBe(1);
          if (command !== "app:config:lint") expect(output).toContain(tag);
          expect(output).toContain(message);
          expect(output).toContain(remediation);
          const json = yield* context.runCli(`lando ${command} --format=json`);
          expect(json.exitCode, json.stdout + json.stderr).toBe(1);
          const payload = JSON.parse(json.stdout.trim().split("\n").at(-1) ?? "");
          const envelope = payload._tag === "result" ? payload.envelope : payload;
          if (command === "app:config:lint") {
            expect(envelope).toMatchObject({
              ok: true,
              result: {
                valid: false,
                violations: [
                  { reason: tag, message, suggestion: remediation, source: { file: conflictingLayer } },
                ],
              },
            });
          } else {
            expect(envelope).toMatchObject({
              ok: false,
              error: { _tag: tag, canonicalFile: canonical, conflictingLayer, message, remediation },
            });
          }
        }
      }
    });

export const cases: readonly GuideCase[] = [
  {
    id: "lando4-skips-unrelated-config",
    reason: "Detecting and converting native YAML use the same set of app Landofiles.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const path = (name: string) => join(context.testDir, name);
        const native = 'name: example\nservices: {web: {type: "php:8.3"}}\n';
        const incidental = {
          "composer.json": '{"require":{"ext-soap":"*"}}\n',
          "settings.yml": "arbitrary: true\n",
        };
        yield* Effect.promise(() => Bun.write(path(".lando.yml"), `lando: ^4\n${native}`));
        for (const [name, content] of Object.entries(incidental))
          yield* Effect.promise(() => Bun.write(path(name), content));
        const command = "lando app:config:translate --format=json";
        const detected = yield* context.runCli(`${command} --detect`);
        expect(detected.exitCode, detected.stdout).toBe(0);
        expect(JSON.parse(detected.stdout).result.matches).toContainEqual(
          expect.objectContaining({ translator: "lando4", confidence: "exact", sourceIds: [".lando.yml"] }),
        );
        const preview = yield* context.runCli(`${command} --from lando4`);
        expect(preview.exitCode, preview.stdout).toBe(0);
        expect(JSON.parse(preview.stdout).result.diagnostics).toEqual([]);
        expect(Bun.YAML.parse(JSON.parse(preview.stdout).result.content)).toMatchObject({ name: "example" });

        yield* Effect.promise(() => Bun.write(path(".lando.yml"), native));
        const written = yield* context.runCli(`${command} --write`);
        expect(written.exitCode, written.stdout).toBe(0);
        expect(JSON.parse(written.stdout).result.written).toEqual([path(".lando.yml")]);
        for (const [name, content] of Object.entries(incidental)) {
          const selected = yield* context.runCli(`${command} --from lando4 --file ${name} --write`);
          expect(selected.exitCode, selected.stdout).toBe(1);
          expect(JSON.parse(selected.stdout).error.diagnostics).toEqual([
            expect.objectContaining({ kind: "unsupported", sourceId: name }),
          ]);
          expect(yield* Effect.promise(() => Bun.file(path(name)).text())).toBe(content);
        }
      }),
  },
  {
    id: "merge-compose-dependency-forms",
    reason: "Compose dependency lists and mappings merge the same way in full and incremental conversion.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        for (const [definition, nested, later] of [
          ['type: "php:8.3"', "overrides", "overrides"],
          ["type: compose", "services", "services"],
          ["type: compose", "services", "overrides"],
        ]) {
          for (const listFirst of [true, false]) {
            const list = "[db]";
            const map =
              "{db: {condition: service_healthy, required: false}, cache: {condition: service_healthy}}";
            const base = `name: deps\nservices:
  db: {type: redis:7}
  cache: {type: redis:7}
  web:
    ${definition}
    ${nested}: {${nested === "services" ? "image: busybox, " : ""}depends_on: ${listFirst ? list : map}}
`;
            const overlay = `services: {web: {${later}: {depends_on: ${listFirst ? map : list}}}}\n`;
            for (const incremental of [false, true]) {
              yield* Effect.promise(() => Bun.write(canonical, base));
              yield* Effect.promise(() => Bun.write(local, overlay));
              if (incremental) {
                const first = yield* context.runCli(`${write} --file .lando.yml`);
                expect(first.exitCode, first.stdout).toBe(0);
              }
              const result = yield* context.runCli(incremental ? `${write} --file .lando.local.yml` : write);
              expect(result.exitCode, result.stdout).toBe(0);
              const config = yield* context.runCli("lando app:config --format=json");
              expect(config.exitCode, config.stdout).toBe(0);
              expect(JSON.parse(config.stdout).result.landofile.services.web.depends_on).toEqual({
                db: { condition: listFirst ? "service_healthy" : "service_started", required: !listFirst },
                cache: { condition: "service_healthy" },
              });
            }
          }
        }
      }),
  },
  {
    id: "drop-legacy-sharing-excludes",
    reason: "Legacy sharing exclusions must not hide project files from converted services.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            file,
            'name: orchard\nrecipe: lamp\nexcludes: [vendor, "!vendor/keep"]\nservices:\n  worker: {type: "node:24"}\n  raw: {api: 4, image: busybox}\n',
          ),
        );
        const result = yield* context.runCli(write);
        expect(result.exitCode, result.stdout).toBe(0);
        const notes = JSON.parse(result.stdout).result.diagnostics;
        expect(
          notes.filter(({ keyPath }: { keyPath: readonly string[] }) => keyPath[0] === "excludes"),
        ).toEqual([
          expect.objectContaining({ sourceId: ".lando.yml", keyPath: ["excludes"], kind: "dropped" }),
        ]);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(config.exitCode, config.stdout).toBe(0);
        const { appserver, worker, raw } = JSON.parse(config.stdout).result.landofile.services;
        for (const service of [appserver, worker, raw]) {
          expect(service.appMount?.excludes).toBeUndefined();
          expect(service.appMount?.includes).toBeUndefined();
        }
      }),
  },
  {
    id: "convert-probe-before-service-user",
    reason: "A later service user must leave the Lando 3 startup check running as root.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        const overlay = "services: {web: {meUser: www-data}}\n";
        yield* Effect.promise(async () => {
          await Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: checks\nservices: {web: {type: php:8.3, healthcheck: id}}\n",
          );
          await Bun.write(local, overlay);
        });
        const first = yield* context.runCli(`${write} --file .lando.yml`);
        expect(first.exitCode, first.stdout).toBe(0);
        expect(yield* Effect.promise(() => local.text())).toBe(overlay);
        const second = yield* context.runCli(`${write} --file .lando.local.yml`);
        expect(second.exitCode, second.stdout).toBe(0);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(config.exitCode, config.stdout).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.services.web).toMatchObject({
          user: "www-data",
          readiness: { command: "id", user: "root" },
        });
      }),
  },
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
    id: "diagnose-legacy-layer-with-init-variants",
    reason: "Live variants from init must not hide the translation remedy for a local layer.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) => diagnoseLegacyLayer("init")(context),
  },
  {
    id: "diagnose-legacy-layer-with-converted-variants",
    reason: "Live variants from conversion must not hide the translation remedy for a local layer.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) => diagnoseLegacyLayer("converted")(context),
  },
  {
    id: "bare-recipe-is-lando3",
    reason: "A recipe id alone requires conversion instead of loading an empty app.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: my-site\nrecipe: lamp\n"),
        );
        const refusal = yield* context.runCli("lando info --format=json");
        expect(refusal.exitCode, refusal.stdout).toBe(1);
        expect(JSON.parse(refusal.stdout).error).toMatchObject({
          _tag: "Lando3LandofileDetected",
          remediation: expect.stringContaining("lando app:config:translate --from lando3 --write"),
        });
        const start = yield* context.runCli("lando start --format=json");
        expect(start.exitCode, start.stdout).toBe(1);
        expect(JSON.parse(start.stdout.trimEnd().split("\n").at(-1) ?? "null")).toMatchObject({
          _tag: "result",
          envelope: { error: { _tag: "Lando3LandofileDetected" } },
        });
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(1);
        expect(JSON.parse(lint.stdout).result.violations).toMatchObject([
          { reason: "Lando3LandofileDetected", path: ["recipe"], line: 2 },
        ]);
        const detected = yield* context.runCli("lando app:config:translate --detect --format=json");
        expect(detected.exitCode, detected.stdout).toBe(0);
        expect(JSON.parse(detected.stdout).result.matches).toEqual([
          expect.objectContaining({ translator: "lando3", confidence: "exact" }),
        ]);
        const translated = yield* context.runCli("lando app:config:translate --format=json");
        expect(translated.exitCode, translated.stdout).toBe(0);
        expect(JSON.parse(translated.stdout).result).toMatchObject({ translator: "lando3" });
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode, written.stdout).toBe(0);
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(0);
        expect(
          JSON.parse(info.stdout)
            .result.services.map(({ service }: { readonly service: string }) => service)
            .sort(),
        ).toEqual(["appserver", "database"]);
      }),
  },
  {
    id: "init-recipe-uses-native-provenance",
    reason: "A recipe block written by Lando 4 still loads natively.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe lamp --name=my-site --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(0);
        expect(JSON.parse(info.stdout).result.services).toContainEqual(
          expect.objectContaining({ service: "appserver" }),
        );
      }),
  },
  {
    id: "split-legacy-recipe",
    reason: "An app still needs conversion when recipe and config are authored in different layers.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const recipe = "recipe: lamp\n";
        const config = "config:\n  webroot: public\n";
        for (const [canonical, local] of [
          [recipe, config],
          [config, recipe],
        ] as const) {
          yield* Effect.promise(() =>
            Bun.write(join(context.testDir, ".lando.yml"), `name: my-site\n${canonical}`),
          );
          yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.local.yml"), local));
          const info = yield* context.runCli("lando info --format=json");
          expect(info.exitCode, info.stdout).toBe(1);
          expect(JSON.parse(info.stdout).error._tag).toBe("Lando3LandofileDetected");
          const translated = yield* context.runCli("lando app:config:translate --format=json");
          expect(translated.exitCode, translated.stdout).toBe(0);
          expect(JSON.parse(translated.stdout).result.translator).toBe("lando3");
          const lint = yield* context.runCli("lando app:config:lint --format=json");
          expect(JSON.parse(lint.stdout).result.violations).toMatchObject([
            { reason: "Lando3LandofileDetected", path: ["recipe"] },
          ]);
        }
      }),
  },
  {
    id: "standalone-dist-recipe",
    reason: "A recipe in the only discovered root layer needs a full conversion.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.dist.yml"), "name: my-site\nrecipe: lamp\n"),
        );
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(1);
        expect(JSON.parse(info.stdout).error).toMatchObject({
          _tag: "Lando3LandofileDetected",
          sourceFile: join(context.testDir, ".lando.dist.yml"),
          remediation: expect.stringContaining("lando app:config:translate --from lando3 --write"),
        });
      }),
  },
  {
    id: "bare-recipe-in-local-layer",
    reason: "A legacy recipe in a different layer cannot change a valid Lando 4 app.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(join(context.testDir, ".lando.yml"), "name: my-site\nlando: ^4\n"),
        );
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.local.yml"), "recipe: lamp\n"));
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(1);
        expect(JSON.parse(info.stdout).error).toMatchObject({
          _tag: "LandofileDialectMixError",
          conflictingLayer: join(context.testDir, ".lando.local.yml"),
          remediation: expect.stringContaining("lando app:config:translate --from lando3 --write"),
        });
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(1);
        expect(JSON.parse(lint.stdout).result.violations).toContainEqual(
          expect.objectContaining({
            reason: "LandofileDialectMixError",
            path: ["recipe"],
            line: 1,
            source: expect.objectContaining({ layer: "local" }),
          }),
        );
      }),
  },
  {
    id: "convert-unsupported-recipes",
    reason: "The loader identifies the dialect independently of whether conversion can expand the recipe.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const [recipe, reason] of [
          ["pantheon", "hoster"],
          ["drupal6", "no-v4-version"],
          ["unknown-recipe", "unknown"],
        ] as const) {
          yield* Effect.promise(() =>
            Bun.write(join(context.testDir, ".lando.yml"), `name: my-site\nrecipe: ${recipe}\n`),
          );
          const info = yield* context.runCli("lando info --format=json");
          expect(info.exitCode, info.stdout).toBe(1);
          expect(JSON.parse(info.stdout).error._tag).toBe("Lando3LandofileDetected");
          const converted = yield* context.runCli(preview);
          expect(converted.exitCode, converted.stdout).toBe(1);
          expect(JSON.parse(converted.stdout).error).toMatchObject({
            _tag: "ConfigTranslateError",
            cause: { _tag: "Lando3UnsupportedRecipeError", reason, keyPath: ["recipe"] },
          });
        }
      }),
  },
  {
    id: "convert-older-drupal",
    reason: "Drupal 7 to 10 convert to lamp with Drush, and Drupal 8 stops until the site runs on PHP 8.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        for (const major of ["7", "9", "10"]) {
          yield* Effect.promise(() => Bun.write(file, `name: my-site\nrecipe: drupal${major}\n`));
          const written = yield* context.runCli(write);
          expect(written.exitCode, written.stdout).toBe(0);
          const config = yield* context.runCli("lando app:config --format=json");
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.landofile).toMatchObject({
            recipe: { id: "lamp", options: { php: "8.1", database: "mysql:8.0", webroot: "." } },
            services: { database: { creds: { user: `drupal${major}`, database: `drupal${major}` } } },
            tooling: { drush: { service: "appserver", cmd: [":drupal-local", "drush"] } },
          });
        }
        const drupal8 = "name: my-site\nrecipe: drupal8\n";
        yield* Effect.promise(() => Bun.write(file, drupal8));
        const refused = yield* context.runCli(write);
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(JSON.parse(refused.stdout).error).toMatchObject({
          _tag: "ConfigTranslateError",
          message: expect.stringContaining("Drupal 8 doesn't run on PHP 8"),
        });
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(drupal8);
        yield* Effect.promise(() => Bun.write(file, `${drupal8}config:\n  php: "7.4"\n`));
        const stillRefused = yield* context.runCli(write);
        expect(stillRefused.exitCode, stillRefused.stdout).toBe(1);
        yield* Effect.promise(() => Bun.write(file, `${drupal8}config:\n  php: "8.1"\n`));
        const upgraded = yield* context.runCli(write);
        expect(upgraded.exitCode, upgraded.stdout).toBe(0);
      }),
  },
  {
    id: "mistyped-v4-recipe",
    reason: "An explicitly Lando 4 file needs repair, not conversion that would add recipe services.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: my-site\nlando: ^4\nservices:\n  cache:\n    type: redis\nrecipe: lamp\n",
          ),
        );
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(1);
        expect(JSON.parse(info.stdout).error).toMatchObject({
          _tag: "LandofileValidationError",
          issues: [
            expect.objectContaining({
              path: ["recipe"],
              line: 6,
              suggestion: expect.stringContaining("lando init"),
            }),
          ],
        });
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(1);
        expect(JSON.parse(lint.stdout).result.violations).toMatchObject([{ path: ["recipe"], line: 6 }]);
        const detected = yield* context.runCli("lando app:config:translate --detect --format=json");
        expect(JSON.parse(detected.stdout).result.matches).toEqual([]);
        const converted = yield* context.runCli(preview);
        expect(converted.exitCode, converted.stdout).toBe(1);
        expect(JSON.parse(converted.stdout).error.remediation).toContain("Remove the recipe line");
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
        const converted = yield* context.runCli(write);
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
        const converted = yield* context.runCli(write);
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
    run: (context) => convertDatabasePort("init")(context),
  },
  {
    id: "convert-converted-recipe-portforward",
    reason: "A converted recipe's database type expression supplies its catalog port.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) => convertDatabasePort("converted")(context),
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
        const converted = yield* context.runCli(write);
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
    id: "refuse-converted-recipe-switch",
    reason: "A local conversion cannot replace the recipe of a converted Lando 3 app.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() => Bun.write(canonical, "name: old-lamp\nrecipe: lamp\n"));
        const base = yield* context.runCli(write);
        expect(base.exitCode, base.stdout).toBe(0);
        const converted = yield* Effect.promise(() => canonical.text());
        const local = Bun.file(join(context.testDir, ".lando.local.yml"));
        yield* Effect.promise(() => Bun.write(local, "recipe: lemp\n"));
        const switched = yield* context.runCli(write);
        expect(switched.exitCode).toBe(1);
        expect(JSON.parse(switched.stdout).error).toMatchObject({
          _tag: "ConfigTranslateError",
          message: expect.stringMatching(/^\.lando\.local\.yml:1: .*from the lamp recipe to lemp\./),
          remediation: expect.stringContaining("lando init --recipe lemp"),
        });
        expect(yield* Effect.promise(() => local.text())).toBe("recipe: lemp\n");
        expect(yield* Effect.promise(() => canonical.text())).toBe(converted);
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
        const first = yield* context.runCli(write);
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
        const second = yield* context.runCli(write);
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
    id: "leave-lando4-files-alone",
    reason: "Only Lando 3 files convert, and an app that can't convert safely stays as it is.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const path = (name: string) => join(context.testDir, name);
        const lando4 = "services:\n  appserver:\n    ports:\n      - 8080:80\n";
        const legacy = "name: mixed\nrecipe: lamp\n";
        yield* Effect.promise(() => Bun.write(path(".lando.yml"), legacy));
        yield* Effect.promise(() => Bun.write(path(".lando.local.yml"), lando4));
        const first = yield* context.runCli(write);
        expect(first.exitCode, first.stdout).toBe(0);
        expect(yield* Effect.promise(() => Bun.file(path(".lando.local.yml")).text())).toBe(lando4);
        const converted = yield* Effect.promise(() => Bun.file(path(".lando.yml")).text());

        const task = "tooling:\n  hi:\n    service: appserver\n    cmd: echo hi\nexcludes: [tmp]\n";
        yield* Effect.promise(() => Bun.write(path(".lando.upstream.yml"), task));
        const refused = yield* context.runCli(write);
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(JSON.parse(refused.stdout).error).toMatchObject({
          _tag: "ConfigTranslateError",
          message: expect.stringContaining(".lando.yml is already Lando 4 and names the lamp recipe"),
          remediation: expect.stringContaining("Move the settings from .lando.upstream.yml into .lando.yml"),
        });
        expect(yield* Effect.promise(() => Bun.file(path(".lando.upstream.yml")).text())).toBe(task);
        expect(yield* Effect.promise(() => Bun.file(path(".lando.yml")).text())).toBe(converted);

        yield* Effect.promise(() => Bun.file(path(".lando.upstream.yml")).delete());
        const both = "services:\n  worker:\n    type: node:24\n";
        yield* Effect.promise(() => Bun.write(path(".lando.local.yml"), both));
        const left = yield* context.runCli(write);
        expect(left.exitCode, left.stdout).toBe(0);
        const command = "lando app:config:translate --from lando3 --file .lando.local.yml --write";
        expect(JSON.parse(left.stdout).result).toMatchObject({
          written: [],
          diagnostics: [{ kind: "needs-review", message: expect.stringContaining(command) }],
        });
        const selected = yield* context.runCli(`${command} --format=json`);
        expect(selected.exitCode, selected.stdout).toBe(0);
        const again = yield* context.runCli(write);
        expect(JSON.parse(again.stdout).result).toMatchObject({ written: [], diagnostics: [] });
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
        const first = yield* context.runCli(write);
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
        const first = yield* context.runCli(write);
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
        const converted = yield* context.runCli(write);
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
    id: "composer-one-moves-to-two",
    reason: "Lando 4 has no Composer 1, so a converted app gets Composer 2 and a note at the authored key.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(file, "name: legacy-wordpress\nrecipe: wordpress\nconfig:\n  composer_version: 1\n"),
        );
        const written = yield* context.runCli(write);
        expect(written.exitCode, written.stdout).toBe(0);
        expect(JSON.parse(written.stdout).result.diagnostics).toContainEqual(
          expect.objectContaining({
            kind: "needs-review",
            keyPath: ["config", "composer_version"],
            span: expect.objectContaining({ start: { line: 4, column: 3 } }),
          }),
        );
        expect(yield* Effect.promise(() => file.text())).not.toContain("composer_version");
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        expect(JSON.parse(lint.stdout).result.valid).toBe(true);
      }),
  },
  {
    id: "convert-recipe-versions",
    reason: "A recipe version Lando 4 lacks moves to the next one its option offers, named or not.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const [config, options, change] of [
          ["", { php: "8.1", database: "mysql:8.0" }, "PHP 7.4 to 8.1 and MySQL 5.7 to 8.0"],
          [
            'config:\n  php: "7.2"\n  database: mariadb:10.3\n',
            { php: "8.1", database: "mariadb:10.11" },
            "PHP 7.2 to 8.1 and MariaDB 10.3 to 10.11",
          ],
        ] as const) {
          yield* Effect.promise(() =>
            Bun.write(join(context.testDir, ".lando.yml"), `name: old-lamp\nrecipe: lamp\n${config}`),
          );
          const written = yield* context.runCli(write);
          expect(written.exitCode, written.stdout).toBe(0);
          const notes: readonly {
            readonly kind: string;
            readonly message: string;
            readonly remediation: string;
          }[] = JSON.parse(written.stdout).result.diagnostics.filter((note: { readonly message: string }) =>
            note.message.includes(" to 8.1"),
          );
          expect(notes).toEqual([
            expect.objectContaining({
              kind: "needs-review",
              message: expect.stringContaining(change),
              remediation: expect.stringContaining("Export the database with Lando 3"),
            }),
          ]);
          const applied = yield* context.runCli("lando app:config --format=json");
          expect(applied.exitCode, applied.stdout).toBe(0);
          expect(JSON.parse(applied.stdout).result.landofile.recipe.options).toMatchObject(options);
        }
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: old-lamp\nrecipe: lamp\nconfig:\n  webroot: my site\n",
          ),
        );
        const refused = yield* context.runCli(write);
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(JSON.parse(refused.stdout).error._tag).toBe("ConfigTranslateError");
      }),
  },
  {
    id: "convert-service-versions",
    reason:
      "Service versions Lando 4 lacks move up under one note; a release line, an image, and a bare type keep their own rules.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            file,
            [
              "name: old-services",
              "services:",
              "  web: {type: node:18}",
              "  api: {type: go:1.24}",
              "  worker: {type: node:24.7.0}",
              "  cache: {type: memcached:1.6}",
              "  db: {type: mysql:5.7, overrides: {image: mysql:5.7.44}}",
              "",
            ].join("\n"),
          ),
        );
        const written = yield* context.runCli(write);
        expect(written.exitCode, written.stdout).toBe(0);
        const diagnostics: readonly {
          readonly kind: string;
          readonly keyPath: readonly (string | number)[];
          readonly message: string;
        }[] = JSON.parse(written.stdout).result.diagnostics;
        const moved = diagnostics.filter(({ message }) => message.includes("Node.js 18 to 22"));
        expect(moved).toEqual([
          expect.objectContaining({
            kind: "needs-review",
            message: expect.stringContaining("Go 1.24 to 1.26"),
          }),
        ]);
        expect(moved[0]?.message).not.toMatch(/24\.7\.0|MySQL|memcached/i);
        expect(diagnostics).toContainEqual(
          expect.objectContaining({ kind: "needs-review", keyPath: ["services", "worker", "type"] }),
        );
        expect(diagnostics).toContainEqual(
          expect.objectContaining({ kind: "rewritten", keyPath: ["services", "cache", "type"] }),
        );
        expect(diagnostics.filter(({ keyPath }) => keyPath[1] === "db" && keyPath[2] === "type")).toEqual([]);
        const applied = yield* context.runCli("lando app:config --format=json");
        expect(applied.exitCode, applied.stdout).toBe(0);
        expect(JSON.parse(applied.stdout).result.landofile.services).toMatchObject({
          web: { type: "node:22" },
          api: { type: "go:1.26" },
          worker: { type: "node:24" },
          cache: { type: "memcached" },
          db: { type: "mysql", image: "mysql:5.7.44" },
        });

        const pinned = yield* context.runCli("lando app:config:set services.web.image node:18");
        expect(pinned.exitCode, pinned.stdout + pinned.stderr).toBe(0);
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        expect(JSON.parse(lint.stdout).result.valid).toBe(true);

        const unknown = "name: old-services\nservices:\n  web: {type: coldfusion:11}\n";
        yield* Effect.promise(() => Bun.write(file, unknown));
        const opened = yield* context.runCli(preview);
        expect(opened.exitCode, opened.stdout).toBe(0);
        expect(JSON.parse(opened.stdout).result).toMatchObject({
          targets: [],
          diagnostics: expect.arrayContaining([
            expect.objectContaining({ kind: "unsupported", keyPath: ["services", "web"] }),
          ]),
        });
        const refused = yield* context.runCli(write);
        expect(refused.exitCode, refused.stdout).toBe(1);
        expect(yield* Effect.promise(() => file.text())).toBe(unknown);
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
          const written = yield* context.runCli(write);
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
    id: "convert-mean-defaults",
    reason: "A converted MEAN app keeps Lando 3's port 80 and its install before the app's own command.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: legacy-mean\nrecipe: mean\nconfig:\n  command: npm run dev\n",
          ),
        );
        const written = yield* context.runCli(write);
        expect(written.exitCode, written.stdout).toBe(0);
        const config = yield* context.runCli("lando app:config --format=json");
        expect(config.exitCode, config.stdout).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.services.api).toMatchObject({
          port: 80,
          command: "npm run dev",
          build: { prepare: [{ run: "npm install" }] },
        });
      }),
  },
  {
    id: "name-the-first-lint-error",
    reason:
      "Preview and write give the first lint error of the converted app, which passes once that is fixed.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            canonical,
            "name: mail\nservices:\n  web:\n    type: php:8.3\n    config:\n      php: conf/php.ini\n  inbox:\n    type: mailhog\n    hogfrom:\n      - web\n    overrides:\n      ports:\n        - 9001:80\n",
          ),
        );
        for (const command of [preview, write]) {
          const converted = yield* context.runCli(command);
          expect(converted.exitCode, converted.stdout).toBe(0);
          expect(JSON.parse(converted.stdout).result.diagnostics).toContainEqual(
            expect.objectContaining({
              kind: "needs-review",
              keyPath: ["services", "web", "configFiles", "php"],
              message: expect.stringContaining("conf/php.ini"),
            }),
          );
        }
        yield* Effect.promise(() => Bun.write(join(context.testDir, "conf/php.ini"), "memory_limit = 1G\n"));
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(JSON.parse(lint.stdout).result, lint.stdout).toMatchObject({ valid: true });
        expect(Bun.YAML.parse(yield* Effect.promise(() => canonical.text()))).toMatchObject({
          services: { inbox: { type: "mailpit", mailFrom: ["web"], ports: ["9001:8025"] } },
        });
      }),
  },
  {
    id: "mixed-event-follows-web-server",
    reason: "An event that mixes nginx and PHP steps drops only the nginx steps when the web server changes.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: legacy-drupal\nrecipe: drupal11\nconfig:\n  via: nginx\nevents:\n  post-start:\n    - appserver: echo a\n    - appserver_nginx: nginx -t\n    - appserver: echo c\n",
          ),
        );
        const written = yield* context.runCli(write);
        expect(written.exitCode, written.stdout).toBe(0);
        const steps = Effect.fnUntraced(function* () {
          const config = yield* context.runCli("lando app:config --format=json");
          expect(config.exitCode, config.stdout).toBe(0);
          return JSON.parse(config.stdout).result.landofile.events["post-start"];
        });
        const php = [
          { cmd: "echo a", service: "appserver" },
          { cmd: "echo c", service: "appserver" },
        ];
        expect(yield* steps()).toEqual([php[0], { cmd: "nginx -t", service: "edge" }, php[1]]);
        const switched = yield* context.runCli("lando app:config:set recipe.options.webserver apache");
        expect(switched.exitCode, switched.stdout).toBe(0);
        expect(yield* steps()).toEqual(php);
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
    allowOverride: true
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
  {
    id: "restore-stock-php-extensions",
    reason: "Opt-in restores stock PHP extensions exactly as previewed and skips custom images.",
    tags: ["translate", "php"],
    layer: "scenario",
    run: restoreStockPhpExtensions,
  },
  {
    id: "restore-php-extensions-in-selected-layer",
    reason: "Only the selected file can receive restored extensions in an incremental conversion.",
    tags: ["translate", "php"],
    layer: "scenario",
    run: restorePhpExtensionsInSelectedLayer,
  },
];
