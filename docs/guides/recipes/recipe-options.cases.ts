import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "toggle-testing-with-task-event",
    reason: "Switching testing off leaves its task event dormant and switching it on re-enables the bracket.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli(
          "lando init . --recipe drupal --name=testing-event --yes --answer=testing=true --format=json",
        );
        expect(init.exitCode, init.stdout).toBe(0);
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, ".lando.local.yml"),
            `events:
  post-phpunit:
    - service: ':host'
      cmd: >-
        echo {{ recipe.testing ? "ran" : services.chrome.creds.user }} >> phpunit-event.txt
`,
          ),
        );
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stdout).toBe(0);
        const marker = Bun.file(join(context.testDir, "phpunit-event.txt"));
        const first = yield* context.runCli("lando --trust-project phpunit");
        expect(first.exitCode, first.stdout + first.stderr).toBe(0);
        expect(yield* Effect.promise(() => marker.text())).toBe("ran\n");
        const disabled = yield* context.runCli(
          "lando app:config:set recipe.options.testing false --format=json",
        );
        expect(disabled.exitCode, disabled.stdout).toBe(0);
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        const info = yield* context.runCli("lando info --format=json");
        expect(info.exitCode, info.stdout).toBe(0);
        const refresh = yield* context.runCli("lando app:cache:refresh --format=json");
        expect(refresh.exitCode, refresh.stdout).toBe(0);
        const inactive = yield* context.runCli("lando phpunit");
        expect(inactive.exitCode).not.toBe(0);
        const drush = yield* context.runCli("lando --trust-project drush --version");
        expect(drush.exitCode, drush.stdout + drush.stderr).toBe(0);
        expect(yield* Effect.promise(() => marker.text())).toBe("ran\n");
        const enabled = yield* context.runCli(
          "lando app:config:set recipe.options.testing true --format=json",
        );
        expect(enabled.exitCode, enabled.stdout).toBe(0);
        const again = yield* context.runCli("lando --trust-project phpunit");
        expect(again.exitCode, again.stdout + again.stderr).toBe(0);
        expect(yield* Effect.promise(() => marker.text())).toBe("ran\nran\n");
      }),
  },
  {
    id: "factory-option-edit",
    reason: "A generated app selects variants without running the trusted recipe factory again.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "factory");
        const counter = join(root, "count");
        yield* Effect.promise(() =>
          Bun.write(
            join(root, "recipe.ts"),
            `export default async ({ cwd }) => {
          const file = Bun.file(cwd + "/count");
          await Bun.write(file, String((await file.exists() ? Number(await file.text()) : 0) + 1));
          return {
            id: "factory", title: "Factory", description: "Optional worker", version: "1.0.0",
            options: { worker: { type: { kind: "boolean" }, default: false } },
            config: { services: { web: { image: "busybox:1.37" } } },
            variants: [{ when: "{{ recipe.worker }}", config: { services: { worker: { image: "alpine:3.21" } } } }],
          };
        };`,
          ),
        );
        const init = yield* context.runCli(
          "lando init . --recipe=./factory --name=factory-demo --yes --trust",
        );
        expect(init.exitCode, init.stderr).toBe(0);
        expect(yield* Effect.promise(() => readFile(counter, "utf8"))).toBe("1");
        const before = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(before.stdout).result.landofile.services).not.toHaveProperty("worker");
        const edit = yield* context.runCli("lando app:config:set recipe.options.worker true");
        expect(edit.exitCode, edit.stderr).toBe(0);
        const after = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(after.stdout).result.landofile.services.worker.image).toBe("alpine:3.21");
        expect(yield* Effect.promise(() => readFile(counter, "utf8"))).toBe("1");
        const file = join(context.testDir, ".lando.yml");
        const text = yield* Effect.promise(() => readFile(file, "utf8"));
        yield* Effect.promise(() => writeFile(file, text.replace(/^ +worker: true.*\n/m, "")));
        const untyped = yield* context.runCli("lando app:config:set recipe.options.worker true");
        expect(untyped.exitCode, untyped.stderr).toBe(0);
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toMatch(/^ +worker: true$/m);
      }),
  },
  {
    id: "unused-option",
    reason: "A change to an unreferenced option warns in previews and writes, but a no-op stays quiet.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe drupal --name=unused-option --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const file = join(context.testDir, ".lando.yml");
        const text = yield* Effect.promise(() => readFile(file, "utf8"));
        yield* Effect.promise(() => writeFile(file, text.slice(0, text.indexOf("\nvariants:"))));
        for (const [edit, warn] of [
          ["set recipe.options.database postgres:18", false],
          ["set recipe.options.webserver nginx --dry-run", true],
          ["set recipe.options.webserver nginx", true],
          ["set recipe.options.webserver nginx", false],
          ["set recipe.options.webserver nginx --dry-run", false],
          ["unset recipe.options.webserver --dry-run", true],
          ["unset recipe.options.webserver", true],
          ["unset recipe.options.webserver", false],
        ] as const) {
          const command = yield* context.runCli(`lando app:config:${edit} --format=json`);
          expect(command.exitCode, command.stdout).toBe(0);
          const { warnings } = JSON.parse(command.stdout);
          expect(warnings, edit).toEqual(
            warn
              ? [
                  expect.objectContaining({
                    code: "LANDO_RECIPE_OPTION_UNUSED",
                    context: { option: "webserver" },
                  }),
                ]
              : [],
          );
        }
      }),
  },
  {
    id: "authored-option-references",
    reason: "A read in any authored source counts, including inactive and indirect reads.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const initial = `name: external
recipe:
  id: external
  version: 1.0.0
  producer:
    sourceKind: local
    packageName: example
    recipeId: external
    manifestVersion: 1.0.0
    contentDigest: sha256:${"0".repeat(64)}
  options:
    theme: light
    other: blue
services:
  web:
    image: alpine
`;
        const task = 'tooling:\n  show:\n    service: web\n    cmd: "echo {{ recipe.theme }}"\n';
        const inactive =
          'variants:\n  - when: false\n    config:\n      services:\n        web:\n          environment:\n            THEME: "{{ recipe.theme }}"\n';
        yield* Effect.promise(() => writeFile(join(context.testDir, "extra.yml"), task));
        yield* Effect.promise(() =>
          writeFile(join(context.testDir, "other.yml"), task.replace("recipe.theme", "recipe.other")),
        );
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, "nested.yml"),
            "includes:\n  - source: ./extra.yml\n    when: false\n",
          ),
        );
        for (const [source, warn] of [
          [task.replace("recipe.theme", "recipe.other"), true],
          [task, false],
          [inactive, false],
          [inactive.replace("recipe.theme", "recipe"), false],
          [inactive.replace("recipe.theme", "recipe[env.SELECTOR]"), false],
          [
            "variants:\n  - when: '{{ eq(recipe.theme, \"other\") }}'\n    config:\n      services:\n        worker:\n          image: alpine\n",
            false,
          ],
          ["includes:\n  - source: ./extra.yml\n", false],
          ["includes:\n  - source: ./other.yml\n    when: true\n", true],
          ["includes:\n  - source: ./extra.yml\n    when: '{{ eq(recipe.other, \"red\") }}'\n", false],
          ["includes:\n  - source: ./nested.yml\n", false],
          [
            "includes:\n  - source: ./missing.yml\n    kind: tooling\n    namespace: tools\n    when: false\n",
            false,
          ],
          ["includes:\n  - source: ./extra.yml\n    kind: tooling\n    namespace: tools\n", false],
          ["", false],
        ] as const) {
          yield* Effect.promise(() => writeFile(file, initial + source));
          if (source === "")
            yield* Effect.promise(() => writeFile(join(context.testDir, ".lando.local.yml"), task));
          const set = yield* context.runCli("lando app:config:set recipe.options.theme dark --format=json");
          expect(set.exitCode, set.stdout).toBe(0);
          expect(JSON.parse(set.stdout).warnings, source).toEqual(
            warn
              ? [
                  expect.objectContaining({
                    code: "LANDO_RECIPE_OPTION_UNUSED",
                    context: { option: "theme" },
                  }),
                ]
              : [],
          );
        }
      }),
  },
  {
    id: "check-only-the-edited-option",
    reason: "An older bundled producer uses today's choices, even under a local override.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe lamp --name=choices --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const file = join(context.testDir, ".lando.yml");
        const text = yield* Effect.promise(() => readFile(file, "utf8"));
        const older = text.replace(/sha256:[a-f0-9]{64}/, `sha256:${"0".repeat(64)}`);
        yield* Effect.promise(() => writeFile(file, older));
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, ".lando.local.yml"),
            "recipe:\n  options:\n    database: mysql:8.0\n",
          ),
        );
        const rejected = yield* context.runCli(
          "lando app:config:set recipe.options.database postgres:18 --format=json",
        );
        expect(rejected.exitCode, rejected.stdout).toBe(1);
        expect(JSON.parse(rejected.stdout).error).toMatchObject({
          _tag: "LandofileWriteValidationError",
          issues: [
            { path: ["recipe", "options", "database"], suggestion: expect.stringContaining("mysql:8.4") },
          ],
        });
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe(older);
        const options = { php: "8.4", composer: false, webroot: ".", database: "mysql:8.4" };
        for (const [name, value] of [
          ["database", "postgres:18"],
          ["databse", "mysql:8.4"],
          ["php", 8.4],
        ] as const) {
          const map = JSON.stringify({ ...options, [name]: value });
          const invalid = yield* context.runCli(
            `lando app:config:set recipe.options '${map}' --type json --format=json`,
          );
          expect(invalid.exitCode, invalid.stdout).toBe(1);
          expect(JSON.parse(invalid.stdout).error).toMatchObject({
            _tag: "LandofileWriteValidationError",
            issues: [{ path: ["recipe", "options", name] }],
          });
          expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe(older);
        }
        const valid = yield* context.runCli(
          `lando app:config:set recipe.options '${JSON.stringify(options)}' --type json --format=json`,
        );
        expect(valid.exitCode, valid.stdout).toBe(0);
        expect(JSON.parse(valid.stdout).result).not.toHaveProperty("value");
        const replaced = Bun.YAML.parse(yield* Effect.promise(() => readFile(file, "utf8")));
        expect(replaced).toHaveProperty("recipe.options", options);
        const typo = yield* context.runCli(
          "lando app:config:set recipe.options.databse mysql:8.0 --format=json",
        );
        expect(typo.exitCode).toBe(1);
        expect(JSON.parse(typo.stdout).error.remediation).toContain('"database"?');
        const secret = yield* context.runCli(
          "lando app:config:set recipe.options.token private-example --format=json",
        );
        expect(secret.exitCode).toBe(1);
        expect(secret.stdout + secret.stderr).not.toContain("private-example");
        yield* Effect.promise(() =>
          writeFile(file, older.replace("database: mariadb:11.4", "database: postgres:18")),
        );
        for (const value of [false, "2"]) {
          const edited = yield* context.runCli(
            `lando app:config:set recipe.options.composer ${value} --format=json`,
          );
          expect(edited.exitCode, edited.stdout).toBe(0);
          expect(JSON.parse(edited.stdout).result).not.toHaveProperty("value");
          const stored = Bun.YAML.parse(yield* Effect.promise(() => readFile(file, "utf8")));
          expect(stored).toHaveProperty("recipe.options.composer", value);
        }
        for (const external of [
          older.replace("sourceKind: bundled", "sourceKind: local"),
          older.replace("@lando/recipe-lamp", "@other/recipe-lamp"),
        ]) {
          yield* Effect.promise(() => writeFile(file, external));
          const set = yield* context.runCli(
            "lando app:config:set recipe.options.database postgres:18 --format=json",
          );
          expect(set.exitCode, set.stdout).toBe(0);
          const lint = yield* context.runCli("lando app:config:lint --format=json");
          expect(lint.exitCode, lint.stdout).toBe(0);
          expect(lint.stdout).not.toContain("landofile.recipe-option");
        }
      }),
  },
  {
    id: "locate-unlisted-options",
    reason: "Choices and typo suggestions point to the root layer whose option is in force.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe drupal --name=typo --yes");
        expect(init.exitCode, init.stderr).toBe(0);
        const file = join(context.testDir, ".lando.yml");
        const text = yield* Effect.promise(() => readFile(file, "utf8"));
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() => writeFile(file, text.replace("webserver: apache", "webserver: apche")));
        yield* Effect.promise(() =>
          writeFile(
            local,
            "recipe:\n  options:\n    webserver: ngnix\n    database: postgres:15\n    databse: mysql:8.0\n",
          ),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        const { valid, violations } = JSON.parse(lint.stdout).result;
        expect(valid).toBe(true);
        expect(violations).toContainEqual(
          expect.objectContaining({
            path: ["recipe", "options", "databse"],
            line: 5,
            severity: "warning",
            suggestion: expect.stringContaining('"database"?'),
          }),
        );
        expect(
          violations.filter(
            ({ path }: { readonly path: readonly string[] }) => path.join(".") === "recipe.options.webserver",
          ),
        ).toEqual([
          expect.objectContaining({
            rule: "landofile.recipe-option",
            severity: "warning",
            source: expect.objectContaining({ file: local }),
            line: 3,
            path: ["recipe", "options", "webserver"],
            suggestion: expect.stringContaining('"nginx"?'),
          }),
        ]);
        expect(violations).toContainEqual(
          expect.objectContaining({
            path: ["recipe", "options", "database"],
            line: 4,
            severity: "warning",
            suggestion: expect.stringContaining("mariadb:11.4"),
          }),
        );
        const wrongKind = yield* context.runCli(
          "lando app:config:set recipe.options.testing true --type string --format=json",
        );
        expect(wrongKind.exitCode).toBe(1);
        expect(JSON.parse(wrongKind.stdout).error.remediation).toMatch(/false.*true/);
      }),
  },
  {
    id: "warn-on-activation",
    reason: "A hand-edited option is advisory on every activation, even without lint or init.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, ".lando.yml"),
            `name: typo
recipe:
  id: drupal
  version: 0.1.0
  producer:
    sourceKind: bundled
    packageName: "@lando/recipe-drupal"
    recipeId: drupal
    manifestVersion: 0.1.0
    contentDigest: sha256:${"0".repeat(64)}
  options:
    testing: false
services:
  web:
    image: alpine
`,
          ),
        );
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() =>
          writeFile(
            local,
            'recipe:\n  options:\n    webserver: ngnix\n    drupal: 12\n    php: 8.0\n    testing: "true"\n',
          ),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        const { violations } = JSON.parse(lint.stdout).result;
        const mistakes = [
          [4, "drupal", /number 12.*text/, /quotes.*drupal: "12"/],
          [5, "php", /number 8\b.*text/, /"8.1".*"8.6"/],
          [6, "testing", /text.*boolean/, /Remove the quotes.*testing: true/],
        ] as const;
        for (const [line, name, message, fix] of mistakes)
          expect(violations).toContainEqual(
            expect.objectContaining({
              line,
              path: ["recipe", "options", name],
              source: expect.objectContaining({ file: local }),
              message: expect.stringMatching(message),
              suggestion: expect.stringMatching(fix),
            }),
          );
        for (const verb of ["start", "restart", "rebuild --yes"]) {
          const run = yield* context.runCli(`lando ${verb} --format=json`);
          expect(run.exitCode, run.stderr || run.stdout).toBe(0);
          const last = JSON.parse(run.stdout.trimEnd().split("\n").at(-1) ?? "");
          const { warnings } = last.envelope ?? last;
          for (const [line, , message, fix] of mistakes)
            expect(warnings).toContainEqual(
              expect.objectContaining({
                code: "LANDO_RECIPE_OPTION_UNLISTED",
                message: expect.stringMatching(
                  new RegExp(`\\.lando\\.local\\.yml:${line}: .*${message.source}`),
                ),
                remediation: expect.stringMatching(fix),
              }),
            );
          expect(warnings).toContainEqual(
            expect.objectContaining({
              code: "LANDO_RECIPE_OPTION_UNLISTED",
              message: expect.stringContaining(".lando.local.yml:3"),
              remediation: expect.stringContaining('"nginx"?'),
            }),
          );
        }
      }),
  },
];
