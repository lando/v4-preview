import { expect } from "bun:test";
import { mkdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { shellArg } from "@lando/paths/shell-quote";
import { AppIdCollisionError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const services = "services:\n  web:\n    type: node:22\n";

const refusal = {
  _tag: "LandofileWriteValidationError",
  issues: expect.arrayContaining([
    expect.objectContaining({ path: ["name"], message: expect.stringContaining("is reserved") }),
  ]),
};

const appIn = (context: Parameters<GuideCase["run"]>[0], root = context.testDir) => {
  const path = (file: string) => join(root, file);
  const write = (content: string, file = ".lando.yml") =>
    Effect.promise(() => Bun.write(path(file), content));
  const run = Effect.fnUntraced(function* (exitCode: number, command: string, args: readonly string[] = []) {
    const argv = ["lando", ...`app:config${command}`.split(" "), ...args, "--format=json"];
    const result = yield* context.runCli(argv, { cwd: root });
    expect(result.exitCode, result.stdout + result.stderr).toBe(exitCode);
    return JSON.parse(result.stdout);
  });
  return {
    path,
    read: (file = ".lando.yml") => Effect.promise(() => Bun.file(path(file)).text()),
    write,
    run,
    /** Edits with an editor that renames the app, after running the statement `first`. */
    editName: Effect.fnUntraced(function* (exitCode: number, name: string, first = "") {
      yield* write(
        `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
${first}
const file = process.argv.at(-1);
writeFileSync(file, readFileSync(file, "utf8").replace(/^name: .*/m, "name: ${name}"));
`,
        "editor.mjs",
      );
      return yield* run(exitCode, " edit", ["--editor", `'${process.execPath}' '${path("editor.mjs")}'`]);
    }),
  };
};

type Context = Parameters<GuideCase["run"]>[0];

/** Creates an app folder with no `name:` and returns a runner for JSON commands in it. */
const folderApp = Effect.fnUntraced(function* (context: Context, relative: string, landofile = services) {
  const root = yield* Effect.promise(async () => {
    await mkdir(join(context.testDir, relative), { recursive: true });
    const real = await realpath(join(context.testDir, relative));
    await Bun.write(join(real, ".lando.yml"), landofile);
    return real;
  });
  return {
    root,
    write: (file: string, content: string) => Effect.promise(() => Bun.write(join(root, file), content)),
    read: (file: string) => Effect.promise(() => Bun.file(join(root, file)).text()),
    remove: (file: string) => Effect.promise(() => rm(join(root, file))),
    /** The command's result envelope; streamed commands print it in their last frame. */
    run: Effect.fnUntraced(function* (
      exitCode: number,
      command: string | readonly string[],
      env?: Record<string, string>,
    ) {
      const args = typeof command === "string" ? command.split(" ") : command;
      const result = yield* context.runCli(["lando", ...args, "--format=json"], {
        cwd: root,
        ...(env === undefined ? {} : { env }),
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(exitCode);
      const last = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
      return last.envelope ?? last;
    }),
  };
});

const database = "services:\n  db:\n    type: postgres\n";

export const cases: readonly GuideCase[] = [
  {
    id: "taken-name-is-refused-until-the-app-gets-its-own",
    reason: "A second folder with a name in use changes nothing until it takes the suggested name.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const first = yield* folderApp(context, "a/shop");
        const second = yield* folderApp(context, "b/shop");
        yield* first.run(0, "start");
        const collision = {
          _tag: "AppIdCollisionError",
          appId: "shop",
          appRoot: second.root,
          ownerRoot: first.root,
          resource: "container",
          suggested: "b-shop",
          message: expect.stringContaining("This app has no `name:`, so it uses its folder's name."),
          remediation: expect.stringContaining("`lando app:config set name b-shop --local`"),
          recovery: {
            kind: "rename",
            rename: {
              kind: "command",
              cwd: second.root,
              argv: ["lando", "app:config", "set", "name", "b-shop", "--local"],
            },
          },
        };
        for (const command of ["start --dry-run", "start", "restart", "rebuild --yes"])
          expect((yield* second.run(1, command)).error).toMatchObject(collision);
        expect((yield* first.run(0, "info")).result.services[0]).toMatchObject({
          app: "shop",
          status: "running",
        });
        // A stopped app still holds its name.
        yield* first.run(0, "stop");
        const error = (yield* second.run(1, "start")).error;
        expect(error).toMatchObject(collision);
        const { recovery } = Schema.decodeUnknownSync(AppIdCollisionError)(error);
        if (recovery.kind !== "rename" || recovery.rename.kind !== "command")
          throw new Error("Expected a local rename command");
        const renamed = yield* context.runCli(recovery.rename.argv, { cwd: recovery.rename.cwd });
        expect(renamed.exitCode, renamed.stdout + renamed.stderr).toBe(0);
        expect(yield* second.read(".lando.local.yml")).toBe("name: b-shop\n");
        expect(yield* second.read(".lando.yml")).toBe(services);
        yield* second.run(0, "start");
        expect((yield* second.run(0, "info")).result.app).toBe("b-shop");
        // Destroying the first app frees its name for another folder.
        yield* first.run(0, "destroy --yes");
        yield* second.run(0, "destroy --yes");
        yield* second.run(0, "app:config unset name --local");
        yield* second.run(0, "start");
        expect((yield* second.run(0, "info")).result.app).toBe("shop");
      }),
  },
  {
    id: "taken-name-of-a-deleted-folder",
    reason: "A name held by a folder that no longer exists offers three ways out and no suggested name.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const first = yield* folderApp(context, "a/shop", database);
        const second = yield* folderApp(context, "b/shop", database);
        yield* first.run(0, "start");
        yield* Effect.promise(() => rm(first.root, { recursive: true }));
        const refused = yield* second.run(1, "start");
        expect(refused.error).toMatchObject({ _tag: "AppIdCollisionError", ownerRoot: first.root });
        expect(refused.error.suggested).toBeUndefined();
        expect(refused.error.recovery).toEqual({
          kind: "restore-folder",
          requiresChoice: true,
          renameIfDifferentApp: {
            kind: "command",
            cwd: second.root,
            argv: ["lando", "app:config", "set", "name", "b-shop", "--local"],
          },
          cleanup: { kind: "destroy-missing-app", root: first.root, dataLoss: true },
        });
        expect(refused.error.remediation).toContain("`lando app:config set name b-shop --local`");
        expect(refused.error.remediation).toContain(
          `\`lando destroy --root ${shellArg(first.root)} --volumes\``,
        );
        yield* second.run(0, ["destroy", "--root", first.root, "--volumes", "--yes"]);
        yield* second.run(0, "start");
      }),
  },
  {
    id: "taken-name-with-a-typescript-local-layer",
    reason: "Lando prints the line to add by hand when the local layer is a file it cannot write.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const first = yield* folderApp(context, "a/shop");
        const second = yield* folderApp(context, "b/shop");
        yield* first.run(0, "start");
        yield* second.write(".lando.local.ts", "export default {};\n");
        yield* second.run(0, "app:trust");
        const error = (yield* second.run(1, "start")).error;
        expect(error.suggested).toBe("b-shop");
        expect(error.recovery).toEqual({
          kind: "rename",
          rename: { kind: "manual", file: ".lando.local.ts", line: 'name: "b-shop",' },
        });
        expect(error.remediation).toContain(error.recovery.rename.file);
        expect(error.remediation).toEndWith(`\n${error.recovery.rename.line}`);
        expect(error.remediation).not.toContain("--local");
        // The command it did not print is refused, and writes no YAML file beside the TypeScript one.
        yield* second.run(1, "app:config set name b-shop --local");
        expect(yield* Effect.promise(() => Bun.file(join(second.root, ".lando.local.yml")).exists())).toBe(
          false,
        );
      }),
  },
  {
    id: "moved-folder-of-a-named-app-is-refused",
    reason: "An app with a name: that moves to another folder is refused until the folder is put back.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* folderApp(context, "sites/shop", `name: storefront\n${database}`);
        yield* app.run(0, "start");
        const moved = join(context.testDir, "sites", "shop-moved");
        yield* Effect.promise(() => rename(app.root, moved));
        const refused = yield* context.runCli("lando start --format=json", { cwd: moved });
        expect(refused.exitCode).toBe(1);
        const error = JSON.parse(refused.stdout.trim().split("\n").at(-1) ?? "").envelope.error;
        expect(error).toMatchObject({
          _tag: "AppIdCollisionError",
          appId: "storefront",
          ownerRoot: app.root,
        });
        expect(error.suggested).toBeUndefined();
        expect(error.recovery).toMatchObject({ kind: "restore-folder", requiresChoice: true });
        yield* Effect.promise(() => rename(moved, app.root));
        const started = yield* app.run(0, "start");
        expect(started.warnings.map(({ code }: { code: string }) => code)).not.toContain(
          "LANDO_APP_FOLDER_RENAMED",
        );
        // Destroyed first, the app moves freely and starts under its name in the new folder.
        yield* app.run(0, "destroy --yes");
        yield* Effect.promise(() => rename(app.root, moved));
        const fresh = yield* context.runCli("lando start --format=json", { cwd: moved });
        expect(fresh.exitCode, fresh.stdout).toBe(0);
      }),
  },
  {
    id: "renamed-folder-warns-about-data-left-behind",
    reason: "An unnamed app whose folder was renamed starts empty and says where the old data is.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* folderApp(context, "sites/kept", database);
        yield* app.run(0, "start");
        const renamed = join(context.testDir, "sites", "kept-renamed");
        yield* Effect.promise(() => rename(app.root, renamed));
        const inRenamed = Effect.fnUntraced(function* (command: string) {
          const result = yield* context.runCli(`lando ${command} --format=json`, { cwd: renamed });
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
          const last = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
          return last.envelope ?? last;
        });
        const started = yield* inRenamed("start");
        expect(started.result.app).toBe("kept-renamed");
        expect(started.warnings).toContainEqual(
          expect.objectContaining({
            code: "LANDO_APP_FOLDER_RENAMED",
            message: expect.stringContaining(app.root),
            remediation: expect.stringContaining("run `lando destroy`, then rename this folder back"),
          }),
        );
        // Following the advice brings the first app, and its data name, back.
        yield* inRenamed("destroy --yes");
        yield* Effect.promise(() => rename(renamed, app.root));
        const back = yield* app.run(0, "start");
        expect(back.result.app).toBe("kept");
        expect(back.warnings.map(({ code }: { code: string }) => code)).not.toContain(
          "LANDO_APP_FOLDER_RENAMED",
        );
        // Moved under another parent with the same folder name, the app still claims "kept": refused.
        const elsewhere = join(context.testDir, "elsewhere", "kept");
        yield* Effect.promise(async () => {
          await mkdir(join(context.testDir, "elsewhere"));
          await rename(app.root, elsewhere);
        });
        const moved = yield* context.runCli("lando start --format=json", { cwd: elsewhere });
        expect(moved.exitCode).toBe(1);
        expect(moved.stdout).toContain('"_tag":"AppIdCollisionError"');
        // Moved and renamed at once, it is a new app, and only the old parent folder is searched.
        const far = join(context.testDir, "elsewhere", "kept-far");
        yield* Effect.promise(() => rename(elsewhere, far));
        const fresh = yield* context.runCli("lando start --format=json", { cwd: far });
        expect(fresh.exitCode, fresh.stdout).toBe(0);
        expect(fresh.stdout).not.toContain("LANDO_APP_FOLDER_RENAMED");
      }),
  },
  {
    id: "kept-data-holds-the-name",
    reason: "Data kept by a destroyed app still holds the app's name against another folder.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const first = yield* folderApp(context, "a/shop", database);
        const second = yield* folderApp(context, "b/shop", database);
        yield* first.run(0, "start");
        yield* first.run(0, "destroy --keep-data --yes");
        expect((yield* second.run(1, "start")).error).toMatchObject({
          _tag: "AppIdCollisionError",
          resource: "volume",
          ownerRoot: first.root,
          suggested: "b-shop",
          message: expect.stringContaining('already keeps its data under the name "shop"'),
        });
      }),
  },
  {
    id: "folder-name-details",
    reason:
      "The folder's name is the real folder's, is never written to a file, and yields to a name you set.",
    tags: ["naming"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* folderApp(context, "real/shop", database);
        const link = join(context.testDir, "link");
        yield* Effect.promise(() => symlink(app.root, link, "dir"));
        const linked = yield* context.runCli("lando app:config --format=json", { cwd: link });
        expect(JSON.parse(linked.stdout).result).toMatchObject({ app: "shop", landofile: { name: "shop" } });
        expect(yield* app.read(".lando.yml")).toBe(database);

        yield* app.write(".lando.local.yml", 'name: ""\n');
        expect((yield* app.run(1, "app:config")).error).toMatchObject({
          _tag: "LandofileValidationError",
          issues: [
            expect.objectContaining({
              path: ["name"],
              suggestion: expect.stringContaining("remove `name:`"),
            }),
          ],
        });
        yield* app.write(".lando.local.yml", 'name: "shop-{{ env.CI_JOB_ID }}"\n');
        expect((yield* app.run(0, "app:config", { CI_JOB_ID: "4711" })).result.app).toBe("shop-4711");
        yield* app.remove(".lando.local.yml");

        const spaced = yield* folderApp(context, "My Client Site");
        expect((yield* spaced.run(0, "app:config")).result.app).toBe("My Client Site");
        yield* spaced.run(0, "start");
        expect((yield* spaced.run(0, "info")).result).toMatchObject({
          app: "My Client Site",
          services: [
            expect.objectContaining({
              app: "my-client-site",
              url: expect.stringContaining("//web.my-client-site.lndo.site"),
            }),
          ],
        });

        // Naming an app that had no name is a rename: its data keeps the folder's name.
        yield* app.run(0, "start");
        yield* app.run(0, "app:config set name storefront");
        expect(yield* app.read(".lando.yml")).toContain("name: storefront");
        yield* app.run(0, "start");
        expect((yield* app.run(0, "info")).result).toMatchObject({ app: "storefront", dataName: "shop" });
      }),
  },
  {
    id: "config-write-refuses-reserved-names",
    reason: "A config write that would give the app a reserved name leaves the file alone.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        const before = `name: shop\n${services}`;
        yield* app.write(before);
        const scratch = yield* app.run(1, " set name scratch-shop-a1b2c3");
        expect(scratch.error).toMatchObject({
          ...refusal,
          remediation: expect.stringContaining("name: shop-a1b2c3"),
        });
        for (const command of [" set name global", " set name global --dry-run"])
          expect((yield* app.run(1, command)).error).toMatchObject(refusal);
        const edited = yield* app.editName(1, "global");
        expect(edited.error).toMatchObject(refusal);
        expect(yield* app.read()).toBe(before);
      }),
  },
  {
    id: "config-write-judges-the-composed-name",
    reason: "The name that counts is the one left after every Landofile layer is merged.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        const before = `name: shop\n${services}`;
        yield* app.write(before);
        yield* app.write("name: global\n", ".lando.dist.yml");
        expect((yield* app.run(1, " unset name")).error).toMatchObject(refusal);
        expect(yield* app.read()).toBe(before);
        yield* app.write("name: my-shop\n", ".lando.local.yml");
        yield* app.run(0, " set name global");
        expect(yield* app.read()).toContain("name: global");
      }),
  },
  {
    id: "config-write-reads-a-typescript-layer",
    reason: "A TypeScript override decides the app name only when it sets one.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        // Lando does not trust approvals stored inside the project, where the scenario keeps its data.
        const root = join(context.testDir, "project");
        const app = appIn(context, root);
        const override = Effect.fnUntraced(function* (landofile: string) {
          yield* app.write(`export default ${landofile};\n`, ".lando.local.ts");
          const trusted = yield* context.runCli("lando app:trust --format=json", { cwd: root });
          expect(trusted.exitCode, trusted.stdout + trusted.stderr).toBe(0);
        });
        const before = `name: shop\n${services}`;
        yield* app.write(before);
        yield* override('{ services: { web: { environment: { MODE: "test" } } } }');
        expect((yield* app.run(1, " set name global")).error).toMatchObject(refusal);
        expect(yield* app.read()).toBe(before);
        yield* override('{ name: "my-shop" }');
        yield* app.run(0, " set name global");
        expect(yield* app.read()).toContain("name: global");
      }),
  },
  {
    id: "config-write-keeps-a-reserved-app-editable",
    reason: "An app that already has a reserved name can still be linted, edited, and renamed.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        yield* app.write(`name: Scratch Old Facade\n${services}`);
        const lint = yield* app.run(1, ":lint");
        expect(lint.result.violations).toContainEqual(
          expect.objectContaining({
            severity: "error",
            path: ["name"],
            message: expect.stringContaining("used by scratch apps"),
            suggestion: expect.stringContaining("name: old-facade"),
          }),
        );
        yield* app.run(0, " set services.web.environment.MODE test");
        expect((yield* app.run(1, " set name global")).error).toMatchObject(refusal);
        yield* app.editName(0, "facade");
        expect(yield* app.read()).toContain("name: facade");
        yield* app.write(`name: Scratch Old Facade\n${services}`);
        yield* app.run(0, " set name old-facade");
        yield* app.run(0, ":lint");
        // A file that cannot load yet can still be repaired one key at a time.
        yield* app.write("name: global\nservices:\n  web:\n    type: 22\n");
        yield* app.run(0, " set services.web.type node:22");
      }),
  },
  {
    id: "config-write-refuses-a-reserved-name-in-an-invalid-file",
    reason: "An unrelated error already in the file does not let a reserved name through.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        const before = "name: shop\nservices:\n  web:\n    type: 22\n";
        yield* app.write(before);
        yield* app.write("name: global\n", ".lando.dist.yml");
        for (const command of [" set name scratch-shop-a1b2c3", " unset name"])
          expect((yield* app.run(1, command)).error).toMatchObject(refusal);
        expect(yield* app.read()).toBe(before);
      }),
  },
  {
    id: "config-edit-keeps-a-merged-buffer-with-a-reserved-name",
    reason: "Edits refused for the app name after another program changed the file are kept for recovery.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = appIn(context);
        yield* app.write(`name: shop\n${services}`);
        // The editor renames the app while another program adds a service to the file on disk.
        const append = [app.path(".lando.yml"), "  other:\n    type: node:22\n"].map((text) =>
          JSON.stringify(text),
        );
        const refused = yield* app.editName(1, "global", `appendFileSync(${append.join(", ")});`);
        expect(refused.error).toMatchObject({
          _tag: "ConfigWriteConflictError",
          issues: refusal.issues,
          recoveryFile: expect.any(String),
        });
        expect(yield* app.read()).toBe(`name: shop\n${services}  other:\n    type: node:22\n`);
      }),
  },
];
