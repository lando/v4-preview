import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const recipeOptions = `name: switches
recipe:
  id: lamp
  version: "0.1.0"
  producer:
    sourceKind: bundled
    packageName: "@lando/recipe-lamp"
    recipeId: lamp
    manifestVersion: "0.1.0"
    contentDigest: sha256:${"0".repeat(64)}
  options:
    testing: false
    workers: 1
    label: "false"
`;
const recipeSwitch = `${recipeOptions}variants:
  - when: "{{ recipe.testing }}"
    config:
      services:
        browser:
          image: selenium/standalone-chromium
`;

export const cases: readonly GuideCase[] = [
  {
    id: "remote-settings-and-variant",
    reason:
      "Remote CLI flags stay text and the selected remote can change without rewriting the variant (#3981).",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const original = `name: remotes
variants:
  - when: "{{ boolean(env.USE_STAGE) }}"
    config:
      remotes:
        stage: # not a top-level remote
          source: ssh
`;
        yield* Effect.promise(() => Bun.write(file, original));
        const off = { env: { USE_STAGE: "0" } };
        const add = yield* context.runCli(
          "lando app:remote:add prod ssh --set port=22 --set enabled=true --format=json",
          off,
        );
        expect(add.exitCode, add.stdout).toBe(0);
        const list = yield* context.runCli("lando app:remote:list --format=json", off);
        expect(JSON.parse(list.stdout).result).toEqual([
          { name: "prod", config: { source: "ssh", port: "22", enabled: "true" } },
        ]);
        const remove = yield* context.runCli("lando app:remote:remove prod --format=json", off);
        expect(remove.exitCode, remove.stdout).toBe(0);
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(original);
        const selected = yield* context.runCli("lando app:remote:list --format=json", {
          env: { USE_STAGE: "1" },
        });
        expect(JSON.parse(selected.stdout).result).toEqual([{ name: "stage", config: { source: "ssh" } }]);
      }),
  },
  {
    id: "local-settings-without-a-service",
    reason: "Local settings survive selection but the only definition is in a disabled variant.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() => Bun.write(file, recipeSwitch));
        yield* Effect.promise(() =>
          Bun.write(local, "services:\n  browser:\n    environment:\n      MODE: dev\n"),
        );
        const result = yield* context.runCli("lando app:cache:refresh --format=json");
        expect(result.exitCode).toBe(1);
        const { error } = JSON.parse(result.stdout);
        expect(error._tag, result.stdout).toBe("LandofileValidationError");
        const [issue] = error.issues;
        expect(issue.source).toMatchObject({ file: local, path: ["services", "browser"] });
        expect(issue.related).toMatchObject([
          { source: { file, path: ["variants", 0, "config", "services", "browser"] } },
        ]);
        expect(issue.message).toMatch(/browser.*type.*image.*build.*variants\[0\].*{{ recipe.testing }}/);
        expect(issue.message).not.toContain(context.testDir);
      }),
  },
  {
    id: "condition-source-and-value",
    reason:
      "A local text override must point back to the authored condition without printing private values.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() =>
          Bun.write(local, 'recipe:\n  options:\n    testing: "true"\n    token: private-example\n'),
        );
        for (const [key, document] of [
          ["variants", recipeSwitch],
          [
            "includes",
            `${recipeOptions}includes:\n  - source: ./extra.yml\n    when: "{{ recipe.testing }}"\n`,
          ],
        ] as const) {
          yield* Effect.promise(() => Bun.write(file, document));
          const result = yield* context.runCli("lando app:config --format=json");
          expect(result.exitCode).toBe(1);
          const { error } = JSON.parse(result.stdout);
          expect(error).toMatchObject({
            _tag: "ConfigExpressionError",
            path: [key, 0, "when"],
            expression: "{{ recipe.testing }}",
          });
          expect(error.message).toContain(`${key}[0].when`);
          expect(error.message).toMatch(/recipe\.testing.*text.*"true"/);
        }
        yield* Effect.promise(() => Bun.write(file, recipeSwitch.replace("recipe.testing", "recipe.token")));
        const secret = yield* context.runCli("lando app:config --format=json");
        expect(JSON.parse(secret.stdout).error.expression).toBe("{{ recipe.token }}");
        expect(secret.stdout).not.toContain("private-example");
      }),
  },
  {
    id: "edit-recipe-option-kinds",
    reason: "A bare CLI argument must not turn a recorded switch into text before selection.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() => Bun.write(file, recipeSwitch));
        const invalid = yield* context.runCli(
          "lando app:config set recipe.options.testing maybe --format=json",
        );
        expect(invalid.exitCode).toBe(1);
        const { error } = JSON.parse(invalid.stdout);
        expect(error).toMatchObject({
          _tag: "LandofileWriteValidationError",
          path: "recipe.options.testing",
        });
        expect(error.message).toContain("boolean");
        expect(error.remediation).toMatch(/true.*false/);
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(recipeSwitch);
        for (const [input, value] of [
          ["testing true", true],
          ["workers 3", 3],
          ["label true", "true"],
          ["extra 42", "42"],
          ["workers 2 --type string", "2"],
        ] as const) {
          const written = yield* context.runCli(`lando app:config set recipe.options.${input} --format=json`);
          expect(written.exitCode, written.stdout).toBe(0);
          expect(JSON.parse(written.stdout).result.value).toBe(value);
        }
        const read = yield* context.runCli("lando app:config get services.browser.image --format=json");
        expect(read.exitCode, read.stdout).toBe(0);
        expect(JSON.parse(read.stdout).result.value).toBe("selenium/standalone-chromium");
      }),
  },
  {
    id: "variant-edits-and-raw-secrets",
    reason:
      "An inactive service is still editable, but neither raw view nor a selected scalar exposes credentials.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() =>
          Bun.write(
            file,
            `name: edits
variants:
  - when: "{{ boolean(default(env.TRY_NGINX, '0')) }}"
    config:
      services:
        edge:
          image: nginx:stable
          environment:
            - API_TOKEN=inactive-example-value
  - config:
      services:
        web:
          image: nginx:stable
          environment:
            API_TOKEN: active-example-value
`,
          ),
        );
        const selected = "variants[0].config.services.edge.image";
        const edit = yield* context.runCli(
          "lando app:config set services.edge.image nginx:mainline --format=json",
          { env: { TRY_NGINX: "0" } },
        );
        expect(edit.exitCode, edit.stdout).toBe(0);
        expect(JSON.parse(edit.stdout)).toMatchObject({
          result: { key: selected, affectedPaths: [selected] },
          warnings: [{ code: "LANDO_CONFIG_VARIANT_TARGET", context: { selector: selected } }],
        });
        for (const TRY_NGINX of ["0", "1"]) {
          const read = yield* context.runCli("lando app:config --format=json", { env: { TRY_NGINX } });
          expect(read.exitCode, read.stdout).toBe(0);
          const { landofile } = JSON.parse(read.stdout).result;
          expect(landofile).not.toHaveProperty("variants");
          expect(landofile.services.edge?.image).toBe(TRY_NGINX === "1" ? "nginx:mainline" : undefined);
        }
        for (const command of [
          "lando app:config --source raw",
          "lando app:config get 'variants[0].config.services.edge.environment[0]'",
          "lando app:config get 'variants[1].config.services.web.environment.API_TOKEN'",
        ]) {
          const read = yield* context.runCli(`${command} --format=json`);
          expect(read.exitCode, read.stdout).toBe(0);
          expect(read.stdout).toContain("[redacted]");
          expect(read.stdout).not.toContain("active-example-value");
        }
      }),
  },
];
