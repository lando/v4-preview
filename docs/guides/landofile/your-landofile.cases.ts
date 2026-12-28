import { expect } from "bun:test";
import { chmod, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const recipeOptions = `name: switches
recipe:
  id: lamp
  version: "0.1.0"
  producer:
    sourceKind: local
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

const checkModeEdit = (
  context: Parameters<GuideCase["run"]>[0],
  options: {
    readonly key: string;
    readonly yaml: string;
    readonly field: string;
    readonly value: unknown;
    readonly infer?: boolean;
    readonly lint?: boolean;
  },
) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      Bun.write(
        join(context.testDir, ".lando.yml"),
        `name: modes
configs:
  ini:
    file: ./.lando.yml
services:
  web:
    image: alpine
    configs:
      - source: ini
        mode: 292
    volumes:
      - type: tmpfs
        target: /scratch
        tmpfs:
          mode: 292
`,
      ),
    );
    const write = yield* context.runCli(
      `lando app:config set 'services.web${options.key ? `.${options.key}` : ""}' '${options.yaml}'${options.infer ? "" : " --type yaml"} --format=json`,
    );
    expect(write.exitCode, write.stderr || write.stdout).toBe(0);
    const read = yield* context.runCli(
      `lando app:config get 'services.web${options.field ? `.${options.field}` : ""}' --jq '.result.value'`,
    );
    expect(read.exitCode, read.stderr || read.stdout).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual(options.value);
    if (options.lint) {
      const lint = yield* context.runCli(
        "lando app:config:lint --jq '[.result.violations[] | select(.path[-1] == \"mode\")]'",
      );
      expect(JSON.parse(lint.stdout)).toEqual([]);
    }
  });

const valuesLandofile = `name: values
services:
  appserver:
    type: php:8.3
  web:
    type: lando
    image: nginx:stable
    schedule:
      - name: old
        every: 0 1 * * *
        run: echo old
`;

export const cases: readonly GuideCase[] = [
  {
    id: "edit-under-translated-null-item",
    reason: "Translation preserves nested edits that replace a null list item with a mapping",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        yield* Effect.promise(() => Bun.write(file, "name: edit-null\nx-items:\n  - null\n"));
        const translation = yield* context.runCli(
          "lando app:config:translate --from lando4 --write --format=json",
        );
        expect(translation.exitCode, translation.stderr || translation.stdout).toBe(0);
        // A nearby comment makes a whole-document rewrite an invalid fallback.
        const generated = yield* Effect.promise(() => file.text());
        yield* Effect.promise(() => Bun.write(file, generated.replace(/^x-items:.*$/m, "$& # retain")));

        const write = yield* context.runCli("lando app:config:set 'x-items[0].label' kept --format=json");
        expect(write.exitCode, write.stderr || write.stdout).toBe(0);
        const read = yield* context.runCli("lando app:config get x-items --jq '.result.value'");
        expect(read.exitCode, read.stderr || read.stdout).toBe(0);
        expect(JSON.parse(read.stdout)).toEqual([{ label: "kept" }]);
        const edited = yield* Effect.promise(() => file.text());
        expect(edited).toContain("x-items: # retain\n");
      }),
  },
  {
    id: "edit-block-and-flow-scalar-lists",
    reason: "Indexed and appended edits have the same values for block and generated flow lists",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const long = "x".repeat(90);
        const edits = [
          { items: ["one"], args: "unset 'x-items[0]'", expected: [] },
          { items: ["one", "two"], args: "set 'x-items[1]' new", expected: ["one", "new"] },
          { items: ["one"], args: "set 'x-items[1]' two", expected: ["one", "two"] },
          {
            items: ["one", "two"],
            args: "set x-items '[one, new, two]' --type yaml",
            expected: ["one", "new", "two"],
          },
          { items: ["one"], args: "set 'x-items[+]' 'two words'", expected: ["one", "two words"] },
          {
            items: ["one"],
            args: "set 'x-items[+]' 'label: kept' --type yaml",
            expected: ["one", { label: "kept" }],
          },
          {
            items: ["one"],
            args: "set 'x-items[1].label' kept",
            expected: ["one", { label: "kept" }],
          },
          { items: ["one"], args: `set 'x-items[0]' ${long}`, expected: [long] },
        ] as const;

        for (const { items, args, expected } of edits) {
          const source = `name: edit-list\nx-items:\n${items.map((item) => `  - ${item}\n`).join("")}`;
          for (const style of ["block", "flow"] as const) {
            yield* Effect.promise(() => Bun.write(file, source));
            if (style === "flow") {
              const translation = yield* context.runCli(
                "lando app:config:translate --from lando4 --write --format=json",
              );
              expect(translation.exitCode, translation.stderr || translation.stdout).toBe(0);
            }
            const before = yield* Effect.promise(() => file.text());
            expect(before).toContain(style === "flow" ? `x-items: [${items.join(", ")}]` : "x-items:\n");
            yield* Effect.promise(() => Bun.write(file, before.replace(/^x-items:.*$/m, "$& # retain")));

            const write = yield* context.runCli(`lando app:config ${args} --format=json`);
            expect(write.exitCode, `${style}, ${args}: ${write.stderr || write.stdout}`).toBe(0);
            const read = yield* context.runCli("lando app:config get x-items --jq '.result.value'");
            expect(read.exitCode, read.stderr || read.stdout).toBe(0);
            expect(JSON.parse(read.stdout), `${style}, ${args}`).toEqual(expected);
            const after = yield* Effect.promise(() => file.text());
            expect(after).toMatch(/^x-items:.* # retain$/m);
          }
        }
      }),
  },
  {
    id: "edit-generated-scalar-list",
    reason: "Set, append and unset items in a generated list without changing nearby comments",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const init = yield* context.runCli("lando init . --recipe=drupal --name=edit-list --yes");
        expect(init.exitCode, init.stderr || init.stdout).toBe(0);
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const generated = yield* Effect.promise(() => file.text());
        const command = '    cmd: [":drupal-local", drush]';
        const commented = `    # Use the project command\n${command} # Keep this note`;
        const edit = "tooling.drush.cmd";
        expect(generated).toContain(`  drush:\n${command}\n`);

        for (const value of [
          commented,
          '    # Use the project command\n    cmd: # Keep this note\n      - ":drupal-local"\n      - drush',
        ]) {
          yield* Effect.promise(() =>
            Bun.write(file, generated.replace(`  drush:\n${command}`, `  drush:\n${value}`)),
          );
          for (const [args, expected] of [
            [`set '${edit}[1]' dr`, [":drupal-local", "dr"]],
            [`set '${edit}[+]' status`, [":drupal-local", "dr", "status"]],
            [`unset '${edit}[0]'`, ["dr", "status"]],
          ] as const) {
            const write = yield* context.runCli(`lando app:config ${args} --format=json`);
            expect(write.exitCode, write.stderr || write.stdout).toBe(0);
            const read = yield* context.runCli(`lando app:config get '${edit}' --jq '.result.value'`);
            expect(read.exitCode, read.stderr || read.stdout).toBe(0);
            expect(JSON.parse(read.stdout)).toEqual(expected);
            const after = yield* Effect.promise(() => file.text());
            expect(after).toContain("  drush:\n    # Use the project command\n");
            expect(after).toMatch(/^ {4}cmd:.* # Keep this note$/m);
          }
        }
      }),
  },
  {
    id: "set-octal-mode-comment",
    reason: "A trailing YAML comment does not change the permission bits written by config set.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "configs[0].mode",
        yaml: "0440 # owner and group",
        field: "configs[0].mode",
        value: 288,
      }),
  },
  {
    id: "set-octal-mode-grant",
    reason: "A YAML grant object sets its nested mode as octal.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "configs[0]",
        yaml: "{source: ini, mode: 0644}",
        field: "configs[0].mode",
        value: 420,
      }),
  },
  {
    id: "set-octal-mode-list",
    reason: "A YAML grant list sets its nested mode as octal.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "configs",
        yaml: "[{source: ini, mode: 0777}]",
        field: "configs[0].mode",
        value: 511,
      }),
  },
  {
    id: "set-octal-mode-untyped-tmpfs",
    reason: "Inferred YAML preserves octal mode and the existing scientific notation for size.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "volumes[0].tmpfs",
        yaml: "{mode: 0500, size: 1e3}",
        field: "volumes[0].tmpfs",
        value: { mode: 320, size: 1000 },
        infer: true,
      }),
  },
  {
    id: "set-octal-mode-service",
    reason: "Replacing a whole service honors nested config modes without changing non-mode YAML values.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "",
        yaml: "{type: compose, image: alpine, configs: [{source: ini, mode: 0440}], x-data: [True, 0x1F, 0123]}",
        field: "",
        value: {
          type: "compose",
          image: "alpine",
          configs: [{ source: "ini", mode: 288 }],
          "x-data": [true, 31, 123],
        },
      }),
  },
  {
    id: "set-octal-mode-round-trip",
    reason: "A written mode reads back as the same permissions without a lint warning.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      checkModeEdit(context, {
        key: "configs[0].mode",
        yaml: "0644",
        field: "configs[0].mode",
        value: 420,
        lint: true,
      }),
  },
  {
    id: "variant-authoring-schema",
    reason: "Describe exposes the authoring list and its children even without a Landofile.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const key of ["variants", "variants[0].config.services.web.image"]) {
          const result = yield* context.runCli(`lando app:config describe '${key}' --format=json`);
          expect(JSON.parse(result.stdout)).toMatchObject({
            ok: true,
            result: { key, schema: expect.any(Object) },
          });
        }
      }),
  },
  {
    id: "config-write-keeps-permissions",
    reason: "Setting and unsetting a key never opens an owner-only Landofile to other users.",
    tags: ["landofile"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(async () => {
          await Bun.write(file, "name: private\nservices:\n  web:\n    type: nginx\n");
          await chmod(file, 0o600);
        });
        for (const command of [
          "lando app:config:set services.web.environment.API_KEY example",
          "lando app:config:unset services.web.environment.API_KEY",
        ]) {
          const result = yield* context.runCli(command);
          expect(result.exitCode, result.stderr).toBe(0);
          const { mode } = yield* Effect.promise(() => stat(file));
          expect(mode & 0o777, command).toBe(0o600);
        }
      }),
  },
  {
    id: "tagged-variant-get",
    reason: "An indexed read sees the authored field below a replacement tag.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: tagged\nvariants:\n  - when: false\n    config:\n      services:\n        web: !override\n          image: alpine\n",
          ),
        );
        const result = yield* context.runCli(
          "lando app:config get 'variants[0].config.services.web.image' --format=json",
        );
        expect(JSON.parse(result.stdout).result.value).toEqual([
          { layer: "canonical", file: expect.any(String), form: "yaml", document: "alpine" },
        ]);
      }),
  },
  {
    id: "variant-forbidden-key",
    reason:
      "Loading, linting, and both lockfile checks give one consistent alternative for a forbidden include.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: invalid\nvariants:\n  - config:\n      includes: [extra.yml]\n",
          ),
        );
        const path = ["variants", 0, "config", "includes"];
        const findings = [];
        for (const cmd of [
          "app:config",
          "app:config:lint",
          "app:includes:verify",
          "app:includes:update --check",
        ]) {
          const result = yield* context.runCli(`lando ${cmd} --format=json`);
          const { error, result: report } = JSON.parse(result.stdout);
          const issues = report?.violations ?? error?.issues;
          expect(issues).toMatchObject([{ path, suggestion: expect.stringContaining("when") }]);
          findings.push(issues[0].suggestion);
        }
        expect(new Set(findings).size).toBe(1);
      }),
  },
  {
    id: "unknown-remote",
    reason: "An unknown app remote is a selection error, not a missing source plugin.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            "name: demo\nremotes:\n  prod:\n    source: missing\n  dev:\n    source: missing\n",
          ),
        );
        for (const command of [
          "push",
          "pull",
          "app:remote:test",
          "app:remote:setup",
          "app:remote:env:list",
        ]) {
          const result = yield* context.runCli(`lando ${command} --remote=prdo --format=json`);
          expect(JSON.parse(result.stdout)).toMatchObject({
            ok: false,
            error: {
              _tag: "RemoteError",
              remote: "prdo",
              message: expect.stringMatching(/prdo.*dev.*prod/),
              remediation: expect.stringContaining("prod"),
            },
          });
        }
        const missing = yield* context.runCli("lando push dev@test --format=json");
        expect(JSON.parse(missing.stdout).error).toMatchObject({
          _tag: "RemoteProviderUnavailableError",
          requested: "missing",
        });
      }),
  },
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
        expect(issue).toMatchObject({
          rule: "landofile.service",
          path: ["services", "browser"],
          source: { file: local, layer: "local", path: ["services", "browser"] },
        });
        expect(issue.related).toMatchObject([
          {
            path: ["services", "browser"],
            source: { file, layer: "canonical", path: ["variants", 0, "config", "services", "browser"] },
          },
        ]);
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
            filePath: file,
            source: { file, layer: "canonical", path: [key, 0, "when"] },
          });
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
  {
    id: "set-value-file",
    reason:
      "--value-file reads a multiline YAML mapping from a file, and refuses a value argument alongside it or neither source.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), valuesLandofile));
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, "schedule.yml"),
            "name: nightly\nevery: 0 2 * * *\nrun: echo nightly\n",
          ),
        );
        const fromFile = yield* context.runCli(
          "lando app:config:set 'services.web.schedule[0]' --type yaml --value-file schedule.yml --format=json",
        );
        expect(fromFile.exitCode, fromFile.stdout + fromFile.stderr).toBe(0);
        expect(JSON.parse(fromFile.stdout).result.value).toEqual({
          name: "nightly",
          every: "0 2 * * *",
          run: "echo nightly",
        });
        const both = yield* context.runCli(
          "lando app:config:set services.appserver.xdebug true --value-file schedule.yml --format=json",
        );
        expect(both.exitCode).toBe(2);
        const neither = yield* context.runCli("lando app:config:set services.appserver.xdebug --format=json");
        expect(neither.exitCode).toBe(2);
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(JSON.parse(lint.stdout).result.valid, lint.stdout).toBe(true);
      }),
  },
  {
    id: "set-value-file-stdin",
    reason:
      "--value-file - reads a multiline YAML mapping from the CLI child's stdin pipe to EOF, then the child exits.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), valuesLandofile));
        const child = yield* context.startCli(
          "lando app:config:set 'services.web.schedule[0]' --type yaml --value-file - --format=json",
          // TEMPORARY: stage tracing for the Windows hang below; stderr is
          // captured in the scenario timeout annotation. Remove with the
          // tracing once diagnosed.
          { stdin: "pipe", env: { LANDO_VALUE_FILE_DEBUG: "worker" } },
        );
        yield* child.write("name: weekly\nevery: 0 3 * * 0\nrun: echo weekly\n");
        // On Windows this scenario hung with no data and no EOF whenever the
        // writer closed immediately after spawn, across four reader surfaces
        // and with the dispatcher capturing stdin before plugin bootstrap:
        // the close lands before the compiled child has started far enough
        // to attach any reader, and that early write-plus-close is lost
        // through the scenario parent's pipe. It then still hung with the
        // pipe held open while the capture read synchronously, falsifying
        // that reader; the capture now reads the descriptor asynchronously.
        // Hold the pipe open for a bounded interval sized to cold Windows
        // child startup to the dispatcher's capture, removing the writer-
        // close variable while early capture plus the async reader is the
        // combination under test. The result timeout only starts once
        // `child.result` is awaited, so this does not eat into it, and a
        // real shell producer keeps its pipe open until it finishes anyway.
        if (process.platform === "win32") yield* Effect.sleep("10 seconds");
        yield* child.closeInput;
        const fromStdin = yield* child.result;
        expect(fromStdin.exitCode, fromStdin.stdout + fromStdin.stderr).toBe(0);
        // TEMPORARY: proves the debug env reached the child; remove with
        // the tracing once the Windows hang is diagnosed.
        expect(fromStdin.stderr).toContain("stage=capture-settled");
        expect(fromStdin.stderr).toContain("stage=resolve-stdin-complete");
        expect(fromStdin.stderr).toContain("stage=stdin-released");
        expect(fromStdin.stderr).toContain("stage=mutation-lock-acquired");
        expect(fromStdin.stderr).toContain("stage=write-attempt-enter");
        expect(fromStdin.stderr).toContain("stage=write-verb-complete");
        expect(fromStdin.stderr).toContain("stage=mutation-body-end");
        expect(fromStdin.stderr).toContain("stage=write-complete");
        expect(fromStdin.stderr).toContain("stage=run-app-config-exit");
        expect(fromStdin.stderr).toContain("stage=terminal-commit-end");
        expect(JSON.parse(fromStdin.stdout).result.value).toEqual({
          name: "weekly",
          every: "0 3 * * 0",
          run: "echo weekly",
        });
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(JSON.parse(lint.stdout).result.valid, lint.stdout).toBe(true);
      }),
  },
];
