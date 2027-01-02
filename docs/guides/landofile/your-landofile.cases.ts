import { expect } from "bun:test";
import { chmod, mkdir, rm, stat, symlink } from "node:fs/promises";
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

const localApp = "name: shop\nservices:\n  web:\n    type: node:22\n";

/** Runs one JSON command in `cwd` and returns its envelope. */
const json = Effect.fnUntraced(function* (
  context: Parameters<GuideCase["run"]>[0],
  exitCode: number,
  command: string,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
) {
  // The format flag leads, so a command that ends in `-- <value>` keeps its value.
  const result = yield* context.runCli(`lando --format=json ${command}`, options);
  expect(result.exitCode, result.stdout + result.stderr).toBe(exitCode);
  return JSON.parse(result.stdout);
});

export const cases: readonly GuideCase[] = [
  {
    id: "build-argument-names",
    reason: "An equals sign belongs in the build argument value. A bad key fails before its value runs.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const app = "name: shop\nservices:\n  web:\n    build:\n      context: .\n      args: ";
        yield* Effect.promise(() => Bun.write(file, `${app}{"A=B": "{{ env.LANDO_MISSING_ARG }}"}\n`));
        const invalid = yield* json(context, 1, "app:config --source resolved");
        expect(invalid.error.issues).toMatchObject([
          { path: ["services", "web", "build", "args", "A=B"], kind: "key-name", line: 6 },
        ]);
        yield* Effect.promise(() => Bun.write(file, `${app}[A=B=C, EMPTY=]\n`));
        const valid = yield* json(context, 0, "app:config --source resolved");
        expect(valid.result.landofile.services.web.build.args).toEqual({ A: "B=C", EMPTY: "" });
      }),
  },
  {
    id: "root-flow-mappings",
    reason: "An empty mapping loads as an empty layer and a populated root map gets private repair advice",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() => Bun.write(canonical, "name: shop\nservices: {web: {type: nginx}}\n"));
        yield* Effect.promise(() => Bun.write(local, "{} # no overrides\n"));

        const valid = yield* context.runCli("lando app:config:lint --format=json");
        expect(valid.exitCode, valid.stdout).toBe(0);
        expect(JSON.parse(valid.stdout).result).toMatchObject({ app: "shop", valid: true });

        const privateValue = "authored-privacy-probe";
        yield* Effect.promise(() => Bun.write(local, `{name: ${privateValue}}\n`));
        const invalid = yield* context.runCli("lando app:config:lint --format=json");
        expect(invalid.exitCode, invalid.stdout).toBe(1);
        expect(invalid.stdout + invalid.stderr).not.toContain(privateValue);
        expect(JSON.parse(invalid.stdout).result).toMatchObject({
          valid: false,
          violations: [
            {
              rule: "landofile.load",
              reason: "LandofileParseError",
              source: { file: local, layer: "local", path: [] },
              line: 1,
              column: 1,
              message: "A populated YAML document root must use a block mapping.",
              suggestion:
                "Replace the outer braces and separating commas with one top-level key: value pair per line.",
            },
          ],
        });

        yield* Effect.promise(() => Bun.write(local, "name: shop\n"));
        yield* Effect.promise(() => Bun.write(canonical, "{} # keep\n"));
        const edit = yield* context.runCli("lando app:config set x-mode local --format=json");
        expect(edit.exitCode, edit.stderr || edit.stdout).toBe(0);
        expect(yield* Effect.promise(() => canonical.text())).toBe("x-mode: local # keep\n");
      }),
  },
  {
    id: "edit-inherited-environment-list",
    reason: "Set and unset in .lando.yml keep the list from .lando.dist.yml intact and in effect.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const dist = join(context.testDir, ".lando.dist.yml");
        const canonical = join(context.testDir, ".lando.yml");
        const original = new TextEncoder().encode(
          "services:\n  web:\n    type: node:22\n    environment: [A=1]\n",
        );
        yield* Effect.promise(() => Bun.write(dist, original));
        yield* Effect.promise(() => Bun.write(canonical, "name: edits\n"));

        for (const [edit, environment] of [
          ["set services.web.environment.B 2", { B: "2" }],
          ["unset services.web.environment.B", {}],
        ] as const) {
          const write = yield* context.runCli(`lando app:config ${edit} --format=json`);
          expect(write.exitCode, write.stderr || write.stdout).toBe(0);
          expect(yield* Effect.promise(() => Bun.file(dist).bytes())).toEqual(original);
          const saved = yield* Effect.promise(() => Bun.file(canonical).text());
          expect(Bun.YAML.parse(saved)).toEqual({ name: "edits", services: { web: { environment } } });

          const read = yield* context.runCli("lando app:config get services.web.environment --format=json");
          expect(read.exitCode, read.stderr || read.stdout).toBe(0);
          expect(JSON.parse(read.stdout).result.value).toEqual({ A: "1", ...environment });
        }
      }),
  },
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
    id: "local-layer-writes",
    reason: "set and unset with --local change only .lando.local.yml, and Git advice follows a real change",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = (name: string) => Bun.file(join(context.testDir, name));
        const write = (name: string, text: string) => Effect.promise(() => Bun.write(file(name), text));
        const read = (name: string) => Effect.promise(() => file(name).text());
        const app = Effect.map(json(context, 0, "app:config"), ({ result }) => result.app);
        yield* write(".lando.yml", localApp);

        // Nothing to remove is not a reason to create the file.
        const inherited = {
          kind: "inherited",
          layer: "canonical",
          file: join(context.testDir, ".lando.yml"),
        };
        expect((yield* json(context, 0, "app:config unset name --local")).result).toMatchObject({
          changed: false,
          effective: inherited,
        });
        expect(yield* Effect.promise(() => file(".lando.local.yml").exists())).toBe(false);

        yield* json(context, 0, "app:config set name shop-feature --local");
        expect(yield* read(".lando.local.yml")).toBe("name: shop-feature\n");
        expect(yield* app).toBe("shop-feature");

        // `local` without its dashes is an extra argument, not a reason to unset the committed name.
        yield* json(context, 2, "app:config unset name local");
        yield* json(context, 2, "app:config unset name --type string --local");
        yield* json(context, 2, "app:config set name test --source raw --local");
        yield* json(context, 2, "app:config unset name --path name --local");
        expect(yield* read(".lando.yml")).toBe(localApp);
        expect(yield* read(".lando.local.yml")).toBe("name: shop-feature\n");

        const rest = "# this checkout only\nservices:\n  web:\n    port: 3000 # keep\n";
        yield* write(".lando.local.yml", `${rest}name: shop-feature\n`);
        yield* json(context, 0, "app:config:set name shop-hotfix --local");
        expect(yield* read(".lando.local.yml")).toBe(`${rest}name: shop-hotfix\n`);

        // A user layer above the local one still decides the value.
        yield* write(
          ".lando.user.yml",
          "name: mine\nservices:\n  web:\n    environment:\n      API_TOKEN: user-private\n",
        );
        const user = { file: join(context.testDir, ".lando.user.yml"), layer: "user" };
        const shadowed = { ...user, kind: "shadowed" };
        const preview = "app:config:set services.web.environment.API_TOKEN local-private --local --dry-run";
        const masked = yield* json(context, 0, preview);
        expect(masked.result).toMatchObject({ changed: true, dryRun: true, effective: shadowed });
        expect(masked.result).not.toHaveProperty("value");
        const text = yield* context.runCli(`lando ${preview} --renderer=plain`);
        expect(text.exitCode, text.stderr).toBe(0);
        expect(text.stdout).toContain(".lando.user.yml");
        expect(`${text.stdout}${text.stderr}${JSON.stringify(masked)}`).not.toMatch(
          /user-private|local-private/u,
        );
        expect(yield* read(".lando.local.yml")).toBe(`${rest}name: shop-hotfix\n`);

        for (const changed of [true, false]) {
          expect((yield* json(context, 0, "app:config set name shop-feature --local")).result).toMatchObject({
            changed,
            effective: shadowed,
          });
        }
        expect((yield* json(context, 0, "app:config unset name --local --dry-run")).result).toMatchObject({
          changed: true,
          effective: { ...user, kind: "still-present" },
        });
        const unset = yield* context.runCli("lando app:config unset name --local --dry-run --renderer=plain");
        expect(unset.exitCode, unset.stderr).toBe(0);
        expect(unset.stdout).toContain(".lando.user.yml");
        expect(unset.stdout).not.toContain("mine");
        expect(yield* read(".lando.local.yml")).toBe(`${rest}name: shop-feature\n`);
        expect(yield* app).toBe("mine");
        yield* write(".lando.user.yml", "name: !reset\n");
        const reset = yield* json(context, 0, "app:config set name shop-reset --local --dry-run");
        expect(reset.result.effective).toEqual({ ...user, kind: "reset" });
        yield* Effect.promise(() => rm(join(context.testDir, ".lando.user.yml")));

        expect((yield* json(context, 0, "app:config:unset name --local")).result).toMatchObject({
          changed: true,
          effective: inherited,
        });
        expect(yield* read(".lando.local.yml")).toBe(rest);
        expect(yield* app).toBe("shop");

        // A typo is refused rather than read as a value, and a dash-leading value follows `--`.
        yield* json(context, 2, "app:config set name shop-typo --locla");
        expect(yield* read(".lando.local.yml")).toBe(rest);
        yield* json(context, 0, "app:config set --local x-option -- -1");
        expect(yield* read(".lando.local.yml")).toContain('x-option: "-1"\n');
        expect((yield* json(context, 0, "app:config unset x-option --local")).result.effective).toEqual({
          kind: "absent",
        });
        expect(yield* read(".lando.yml")).toBe(localApp);

        const env = {
          GIT_CONFIG_GLOBAL: join(context.testDir, "empty-config"),
          GIT_CONFIG_NOSYSTEM: "1",
          XDG_CONFIG_HOME: context.testDir,
        };
        const init = Bun.spawnSync(["git", "init", "-q"], {
          cwd: context.testDir,
          env: { PATH: process.env.PATH, ...env },
        });
        expect(init.exitCode).toBe(0);
        const gitAdvice = Effect.fnUntraced(function* (name: string) {
          const { warnings } = yield* json(context, 0, `app:config set name ${name} --local`, { env });
          return warnings
            .filter(({ code }: { code: string }) => code === "LANDO_CONFIG_LINT_FINDINGS")
            .flatMap(({ issues }: { issues: readonly { reason?: string }[] }) => issues)
            .map(({ reason }: { reason?: string }) => reason);
        });
        expect(yield* gitAdvice("shop-feature")).toEqual(["local-file-not-ignored"]);
        expect(yield* gitAdvice("shop-feature")).toEqual([]);
        yield* write(".gitignore", ".lando.local.yml\n");
        expect(yield* gitAdvice("shop-hotfix")).toEqual([]);
      }),
  },
  {
    id: "local-layer-refusals",
    reason: "--local never writes a file Lando cannot edit safely, and only set and unset take it",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        // Lando does not trust approvals stored inside the project, where the scenario keeps its data.
        const cwd = join(context.testDir, "project");
        const path = (name: string) => join(cwd, name);
        const write = (name: string, text: string) => Effect.promise(() => Bun.write(path(name), text));
        const read = (name: string) => Effect.promise(() => Bun.file(path(name)).text());
        const unwritable = Effect.fnUntraced(function* (command: string) {
          expect((yield* json(context, 1, command, { cwd })).error._tag).toBe("NotImplementedError");
        });
        yield* Effect.promise(() => mkdir(cwd));
        yield* write(".lando.yml", localApp);

        yield* write(".lando.local.ts", "export default {};\n");
        yield* json(context, 0, "app:trust", { cwd });
        yield* unwritable("app:config set name shop-feature --local");
        expect(yield* Effect.promise(() => Bun.file(path(".lando.local.yml")).exists())).toBe(false);
        yield* Effect.promise(() => rm(path(".lando.local.ts")));

        const templated = "template: mustache\nname: shop-feature\n";
        yield* write(".lando.local.yml", templated);
        for (const command of ["set name shop-hotfix", "unset name"])
          yield* unwritable(`app:config ${command} --local`);
        expect(yield* read(".lando.local.yml")).toBe(templated);

        yield* Effect.promise(() => rm(path(".lando.local.yml")));
        yield* write("elsewhere.yml", "name: shop-feature\n");
        yield* Effect.promise(() => symlink(path("elsewhere.yml"), path(".lando.local.yml")));
        for (const command of ["app:config set name shop-hotfix", "app:config:unset name"])
          yield* unwritable(`${command} --local`);
        expect(yield* read("elsewhere.yml")).toBe("name: shop-feature\n");

        yield* Effect.promise(() => rm(path(".lando.local.yml")));
        yield* write(".lando.local.yml", "name: shop-feature\n");
        // Every other verb, and the config that isn't an app's, treats the flag as a usage error.
        for (const command of [
          "app:config get name --local",
          "app:config edit --local --editor true",
          "config set router.httpPort 8080 --local",
          "global:config set name shop-feature --local",
        ])
          yield* json(context, 2, command, { cwd });
        expect(yield* read(".lando.local.yml")).toBe("name: shop-feature\n");
        expect(yield* read(".lando.yml")).toBe(localApp);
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
          expect(JSON.parse(written.stdout).result).not.toHaveProperty("value");
          const [option] = input.split(" ");
          const stored = Bun.YAML.parse(yield* Effect.promise(() => Bun.file(file).text()));
          expect(stored).toHaveProperty(`recipe.options.${option}`, value);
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
        worker:
          from: web
          command: bin/jobs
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
        const worker = yield* context.runCli(
          "lando app:config set services.worker.command bin/queue --format=json",
          { env: { TRY_NGINX: "0" } },
        );
        expect(worker.exitCode, worker.stdout).toBe(0);
        expect(JSON.parse(worker.stdout)).toMatchObject({
          result: { key: "variants[0].config.services.worker.command" },
          warnings: [{ code: "LANDO_CONFIG_VARIANT_TARGET" }],
        });
        for (const TRY_NGINX of ["0", "1"]) {
          const read = yield* context.runCli("lando app:config --format=json", { env: { TRY_NGINX } });
          expect(read.exitCode, read.stdout).toBe(0);
          const { landofile } = JSON.parse(read.stdout).result;
          expect(landofile).not.toHaveProperty("variants");
          expect(landofile.services.edge?.image).toBe(TRY_NGINX === "1" ? "nginx:mainline" : undefined);
          expect(landofile.services.worker?.command).toBe(TRY_NGINX === "1" ? "bin/queue" : undefined);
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
      "--value-file stores a file's content as the value on every app set form, keeps it out of the confirmation, and refuses bad or empty input without writing or echoing it.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const path = (name: string) => join(context.testDir, name);
        const write = (name: string, content: string | Uint8Array) =>
          Effect.promise(() => Bun.write(path(name), content));
        const read = (name: string) => Effect.promise(() => Bun.file(path(name)).text());
        const get = (key: string) =>
          Effect.map(json(context, 0, `app:config get '${key}'`), ({ result }) => result.value);
        const job = "services.web.schedule[0]";
        const note = "services.web.environment.NOTE";
        yield* write(".lando.yml", valuesLandofile);

        // A byte-order mark and the final newline are framing, not content.
        yield* write("schedule.yml", "\uFEFFname: nightly\nevery: 0 2 * * *\nrun: echo nightly\n");
        const set = `app:config:set '${job}' --type yaml --value-file schedule.yml`;
        const preview = yield* json(context, 0, `${set} --dry-run`);
        expect(preview.result).toMatchObject({ changed: true, dryRun: true, key: job });
        expect(preview.result).not.toHaveProperty("value");
        expect(yield* read(".lando.yml")).toBe(valuesLandofile);
        for (const changed of [true, false]) {
          const confirmed = yield* json(context, 0, set);
          expect(confirmed.result).toMatchObject({ changed, key: job });
          expect(confirmed.result).not.toHaveProperty("value");
          expect(JSON.stringify(confirmed)).not.toContain("nightly");
        }
        expect(yield* get(job)).toEqual({ name: "nightly", every: "0 2 * * *", run: "echo nightly" });
        const lint = yield* json(context, 0, "app:config:lint");
        expect(lint.result.valid, JSON.stringify(lint)).toBe(true);

        // Only one trailing newline is dropped, and a relative path starts from the invocation directory.
        yield* Effect.promise(() => mkdir(path("notes")));
        yield* write("notes/note.txt", "ship on friday\n\n");
        const setNote = `lando app:config set ${note} --type string --value-file note.txt --renderer=plain`;
        for (const command of [setNote, `${setNote} --dry-run`]) {
          const text = yield* context.runCli(command, { cwd: path("notes") });
          expect(text.exitCode, text.stderr).toBe(0);
          expect(text.stdout).toContain(note);
          expect(text.stdout + text.stderr).not.toMatch(/friday|\[redacted\]/u);
        }
        expect(yield* get(note)).toBe("ship on friday\n");

        // Loading can put authored names in a diagnostic path, not just in its message.
        const before = yield* read(".lando.yml");
        for (const [key, type, content, tag] of [
          ["tooling", "yaml", 'canarytask: {cmd: "make {{ sources.main }}"}', "NotImplementedError"],
          [
            "services",
            "string",
            "{{ { canaryweb: { container_name: 'blocked' } } }}",
            "ComposeKeyRejectedError",
          ],
        ] as const) {
          yield* write("rejected.txt", content);
          const failed = yield* context.runCli(
            `lando app:config:set ${key} --type ${type} --value-file rejected.txt --format=json`,
          );
          expect(failed.exitCode, failed.stdout + failed.stderr).toBe(1);
          expect(JSON.parse(failed.stdout).error._tag).toBe(tag);
          expect(failed.stdout + failed.stderr).not.toContain("canary");
        }

        yield* write("local.txt", "this checkout\n");
        const local = yield* json(context, 0, `app:config set ${note} --local --value-file local.txt`);
        expect(local.result).toMatchObject({ changed: true });
        expect(local.result).not.toHaveProperty("value");
        expect(Bun.YAML.parse(yield* read(".lando.local.yml"))).toHaveProperty(note, "this checkout");

        // The file's content is refused by the same rules as an argument, without being repeated.
        for (const content of ["name: [canary-unclosed\n", "name: canary-tagged\nrun: !reset now\n"]) {
          yield* write("refused.yml", content);
          const refused = yield* context.runCli(
            `lando app:config set '${job}' --type yaml --value-file refused.yml --format=json`,
          );
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout).error._tag).toBe("LandofileWriteValidationError");
          expect(refused.stdout + refused.stderr).not.toContain("canary");
        }

        yield* write("large.txt", "a".repeat(1_048_577));
        yield* write("nul.txt", new Uint8Array([0x61, 0x00, 0x62]));
        yield* write("binary.txt", new Uint8Array([0xff, 0xfe, 0xfd]));
        // Nothing but a byte-order mark and one newline is a producer that failed.
        yield* write("empty.txt", "\uFEFF\r\n");
        for (const [command, field, reason] of [
          [`app:config set ${note} friday --value-file local.txt`, "value-file", "conflict"],
          [`app:config:set ${note}`, "value-file", "required"],
          ["app:config set --value-file local.txt", "key", "required"],
          [`app:config set ${note} --value-file absent.txt`, "value-file", "missing"],
          [`app:config set ${note} --value-file large.txt`, "value-file", "too-large"],
          [`app:config set ${note} --value-file nul.txt`, "value-file", "nul-byte"],
          [`app:config set ${note} --value-file binary.txt`, "value-file", "invalid-utf8"],
          [`app:config get ${note} --value-file local.txt`, "value-file", "unsupported"],
          [`app:config set ${note} --value-file=`, "value-file", "empty"],
          [`app:config set ${note} --value-file empty.txt`, "value-file", "empty-content"],
          [`app:config:set ${note} --value-file empty.txt`, "value-file", "empty-content"],
          [`app:config set ${note} --value-file notes`, "value-file", "directory"],
        ] as const) {
          const { error } = yield* json(context, 2, command);
          expect(error, command).toMatchObject({ _tag: "CommandInputValidationError", field, reason });
        }
        const dedicated = yield* json(context, 2, `app:config:unset ${note} --value-file -`);
        expect(dedicated.error).toMatchObject({ _tag: "UnknownCliFlagError", flag: "--value-file" });

        expect(yield* read(".lando.yml")).toBe(before);

        // An empty string is still a value when it is the argument.
        const emptied = yield* json(context, 0, `app:config set ${note} '' --type string`);
        expect(emptied.result).toMatchObject({ changed: true, key: note });
        expect(emptied.result).not.toHaveProperty("value");
        expect(Bun.YAML.parse(yield* read(".lando.yml"))).toHaveProperty(note, "");

        // A key the file adds reaches a merge consumer, which is reported as the whole setting.
        const merged = "name: merged\nx-base: &base\n  keep: one\nx-copy:\n  <<: *base\n  extra: two\n";
        const cwd = path("merged");
        yield* Effect.promise(() => mkdir(cwd));
        yield* write("merged/base.yml", "{keep: one, canaryfield: innocent}\n");
        const setBase = "app:config set x-base --type yaml --value-file base.yml";
        for (const format of ["json", "plain"] as const) {
          yield* write("merged/.lando.yml", merged);
          for (const dryRun of [true, false]) {
            const flag = format === "json" ? "--format=json" : "--renderer=plain";
            const result = yield* context.runCli(`lando ${setBase} ${flag}${dryRun ? " --dry-run" : ""}`, {
              cwd,
            });
            expect(result.exitCode, result.stdout + result.stderr).toBe(0);
            expect(result.stdout + result.stderr).not.toContain("canaryfield");
            if (format === "json") {
              const receipt = JSON.parse(result.stdout).result;
              expect(receipt).toMatchObject({ changed: true, dryRun, affectedPaths: ["x-base", "x-copy"] });
              expect(receipt).not.toHaveProperty("value");
            } else expect(result.stdout).toContain("x-copy");
            if (dryRun) expect(yield* read("merged/.lando.yml")).toBe(merged);
          }
          const copy = yield* json(context, 0, "app:config get x-copy", { cwd });
          expect(copy.result.value).toEqual({ keep: "one", canaryfield: "innocent", extra: "two" });
        }
      }),
  },
  {
    id: "set-document-size-limit",
    reason: "Oversized config edits leave the Landofile unchanged and retain verified replacement advice.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const value = "canary-value";
        yield* Effect.promise(() => Bun.write(join(context.testDir, "value.txt"), value));

        for (const { key, before, canReplace } of [
          { key: "x-limit", before: "previousval", canReplace: false },
          { key: "x-limit.a", before: "{a: g, b: h}", canReplace: false },
          { key: "x-limit.a", before: "{a: a-much-longer-original-value, b: h}", canReplace: true },
        ]) {
          const original = `${`name: capped\nx-limit: ${before}\n#`.padEnd(1_048_575, "p")}\n`;
          yield* Effect.promise(() => Bun.write(file, original));

          const { error } = yield* json(
            context,
            1,
            `app:config set ${key} --type string --value-file value.txt`,
          );

          expect(error._tag).toBe("LandofileWriteValidationError");
          if (canReplace) expect(error.issues[0].suggestion).toMatch(/\bset ['"]?x-limit['"]? "<value>"/);
          else expect(error.issues).toMatchObject([{ path: [], reason: "document-too-large" }]);
          const diagnostics = JSON.stringify([error.remediation, error.issues]);
          expect(diagnostics).not.toContain(value);
          expect(diagnostics).not.toMatch(/\b(?!1048576\b)\d{7}\b/);
          expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(original);
        }

        yield* Effect.promise(() => Bun.write(join(context.testDir, "value.txt"), "g".repeat(1_048_576)));
        for (const original of ["name: capped\nx-limit: g\n", "name: capped\nx-limit: &v g\nx-copy: *v\n"]) {
          yield* Effect.promise(() => Bun.write(file, original));
          for (const flag of [" --dry-run", ""]) {
            const { exitCode, stdout, stderr } = yield* context.runCli(
              `lando app:config set x-limit --type string --value-file value.txt --format=json${flag}`,
            );
            expect(exitCode, stdout + stderr).toBe(1);
            const { error } = JSON.parse(stdout);
            expect(error).toMatchObject({
              _tag: "LandofileWriteValidationError",
              issues: [{ path: [], reason: "document-too-large" }],
            });
            expect(error.issues[0]).not.toHaveProperty("suggestion");
            expect(error.remediation).toMatch(/\S/);
            expect(error.remediation).not.toContain("lando app:config edit");
            expect(stdout + stderr).not.toContain("g".repeat(32));
            const diagnostics = JSON.stringify([error.remediation, error.issues]);
            expect(diagnostics).not.toMatch(/\b(?!1048576\b)\d{7}\b/);
            expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(original);
          }
        }
      }),
  },
  {
    id: "set-value-file-stdin",
    reason:
      "--value-file - stores multiline YAML piped to a real CLI child that sees EOF at once, and refuses invalid or empty stdin without writing or echoing it.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const job = "services.web.schedule[0]";
        const pipe = Effect.fnUntraced(function* (source: string, input: string) {
          const child = yield* context.startCli(
            `lando app:config set '${job}' --type yaml --value-file ${source} --format=json`,
            { stdin: "pipe" },
          );
          yield* child.write(input);
          yield* child.closeInput;
          return yield* child.result;
        });
        const stored = Effect.map(json(context, 0, `app:config get '${job}'`), ({ result }) => result.value);
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), valuesLandofile));

        const weekly = { name: "weekly", every: "0 3 * * 0", run: "echo weekly" };
        const set = yield* pipe("-", "name: weekly\nevery: 0 3 * * 0\nrun: echo weekly\n");
        expect(set.exitCode, set.stdout + set.stderr).toBe(0);
        const receipt = JSON.parse(set.stdout).result;
        expect(receipt).toMatchObject({ changed: true, key: job });
        expect(receipt).not.toHaveProperty("value");
        expect(set.stdout + set.stderr).not.toContain("weekly");
        expect(yield* stored).toEqual(weekly);
        const lint = yield* json(context, 0, "app:config:lint");
        expect(lint.result.valid, JSON.stringify(lint)).toBe(true);

        // A producer that closes the pipe without writing leaves the file byte for byte.
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const saved = yield* Effect.promise(() => file.text());
        const empty = yield* pipe("-", "");
        expect(empty.exitCode, empty.stdout + empty.stderr).toBe(2);
        expect(JSON.parse(empty.stdout).error).toMatchObject({
          _tag: "CommandInputValidationError",
          field: "value-file",
          reason: "empty-content",
        });
        expect(yield* Effect.promise(() => file.text())).toBe(saved);

        const refused = yield* pipe("-", "name: canary-stdin\nrun: !reset now\n");
        expect(refused.exitCode, refused.stdout + refused.stderr).toBe(1);
        expect(JSON.parse(refused.stdout).error._tag).toBe("LandofileWriteValidationError");
        expect(refused.stdout + refused.stderr).not.toContain("canary");
        expect(yield* Effect.promise(() => file.text())).toBe(saved);

        // A path that names stdin reads the same pipe. Windows has no such path.
        if (process.platform === "win32") return;
        const alias = yield* pipe("/dev/stdin", "name: hourly\nevery: 0 * * * *\nrun: echo hourly\n");
        expect(alias.exitCode, alias.stdout + alias.stderr).toBe(0);
        expect(yield* stored).toEqual({ name: "hourly", every: "0 * * * *", run: "echo hourly" });
      }),
  },
  {
    id: "set-from-file",
    reason: "Both app set forms apply a private batch from a file or stdin, or leave the original intact.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const settings = join(context.testDir, "settings.yml");
        const input =
          'services.web.environment.MODE: test\nservices.web.environment.DEBUG: "true"\nservices.web.init: true\n';
        yield* Effect.promise(() => Bun.write(file, valuesLandofile));
        yield* Effect.promise(() => Bun.write(settings, input));
        const read = Effect.promise(() => Bun.file(file).text());
        const set = "app:config set --from-file settings.yml";
        const receipt = {
          changed: true,
          key: "[redacted]",
          affectedPaths: ["entry[0]", "entry[1]", "entry[2]"],
        };
        const preview = yield* json(context, 0, `${set} --dry-run`);
        expect(preview.result).toMatchObject({ ...receipt, dryRun: true });
        expect(preview.result).not.toHaveProperty("value");
        expect(yield* read).toBe(valuesLandofile);
        const saved = yield* json(context, 0, set);
        expect(saved.result).toMatchObject({ ...receipt, dryRun: false });
        expect(saved.result).not.toHaveProperty("value");
        expect((yield* json(context, 0, "app:config get services.web.environment.MODE")).result.value).toBe(
          "test",
        );
        expect((yield* json(context, 0, "app:config get services.web.environment.DEBUG")).result.value).toBe(
          "true",
        );
        expect((yield* json(context, 0, "app:config get services.web.init")).result.value).toBe(true);
        const unchanged = yield* json(context, 0, set);
        expect(unchanged.result).toMatchObject({ changed: false, affectedPaths: [] });
        expect(unchanged.result).not.toHaveProperty("value");
        const before = yield* read;
        yield* Effect.promise(() =>
          Bun.write(settings, "x-private-selector: canary\nservices.web.init: [canary]\n"),
        );
        for (const option of ["", " --dry-run"]) {
          const failure = yield* json(context, 1, set + option);
          expect(failure.error._tag).toBe("LandofileWriteValidationError");
          expect(JSON.stringify(failure)).not.toMatch(/canary|private-selector/);
          expect(yield* read).toBe(before);
        }
        const child = yield* context.startCli("lando app:config:set --from-file - --local --format=json", {
          stdin: "pipe",
        });
        yield* child.write('{"x-private-selector":"canary","x-empty":null}\n');
        yield* child.closeInput;
        const result = yield* child.result;
        expect(result.exitCode, result.stderr).toBe(0);
        expect(result.stdout + result.stderr).not.toMatch(/canary|private-selector/);
        expect(JSON.parse(result.stdout).result.affectedPaths).toEqual(["entry[0]", "entry[1]"]);
        const local = yield* Effect.promise(() => Bun.file(join(context.testDir, ".lando.local.yml")).text());
        expect(Bun.YAML.parse(local)).toEqual({ "x-private-selector": "canary", "x-empty": null });
        expect(yield* read).toBe(before);
      }),
  },
];
