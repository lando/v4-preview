import { expect } from "bun:test";
import { join } from "node:path";
import { emitLandofileYamlEither, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const preview = "lando app:config:translate --from lando3 --format=json";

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

export const cases: readonly GuideCase[] = [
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
];
