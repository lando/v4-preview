import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { PluginRegistry } from "@lando/core/services";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect, Exit, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const lando = resolve(import.meta.dirname, "../../../core/bin/lando.ts");
const LANDO_PLUGIN = "@lando/notify-lando";

const write = (path: string, content: string) =>
  Effect.promise(async () => {
    await Bun.write(path, content);
  });

interface PluginProject {
  readonly cwd: string;
  /** The plugin's folder in the project. */
  readonly folder: (name?: string) => string;
  /** Writes the plugin's code, which records `version` in a file outside the project when it runs. */
  readonly code: (version: string, name?: string) => Effect.Effect<void>;
  /** The versions that ran so far, in order. */
  readonly ran: Effect.Effect<readonly string[]>;
  readonly run: (
    command: string,
    cwd?: string,
  ) => Effect.Effect<{ readonly exitCode: number; readonly stdout: string }, unknown>;
  /** What a command reports in JSON: the error's tag and the plugins and files it asks about. */
  readonly asks: (
    command: string,
    cwd?: string,
  ) => Effect.Effect<
    { readonly exitCode: number; readonly error?: string; readonly items?: readonly string[] },
    unknown
  >;
}

const pluginServiceApp = (settings = "") =>
  `name: project\nservices:\n  web:\n    type: demo\n    image: alpine:3.22\n${settings}`;

const lastResult = (stdout: string) => {
  const last = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  return last.envelope ?? last;
};

/** A project in `<testDir>/<app>` with its own plugins, each with a `<name>:hello` command and a `<name>` service type. */
const pluginProject = Effect.fnUntraced(function* (
  context: ScenarioContext,
  {
    app = "project",
    plugins = { demo: "@example/demo" },
    landofile = `name: ${app}\n`,
  }: {
    readonly app?: string;
    readonly plugins?: Readonly<Record<string, string>>;
    readonly landofile?: string;
  } = {},
) {
  const cwd = join(context.testDir, app);
  const log = join(context.testDir, `${app}-ran.txt`);
  const folder = (name = "demo") => join(cwd, ".lando", "plugins", name);
  const code: PluginProject["code"] = (version, name = "demo") =>
    write(
      join(folder(name), "index.ts"),
      `import { appendFileSync } from "node:fs";
import { Effect, Schema } from "effect";
appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${version}\n`)});
export const commands = new Map([["${name}:hello", async () => ({
  id: "${name}:hello", namespace: "${name}", bootstrap: "app", resultSchema: Schema.String,
  run: () => Effect.succeed("hello from ${version}"),
})]]);
export const serviceTypes = new Map([["${name}", {
  id: "${name}", name: "${name}", base: "lando", schema: Schema.Unknown,
  resolve: ({ service }) => Effect.succeed({ base: "lando", normalizedConfig: service, features: [{ id: "service-lando.lando" }] }),
}]]);
`,
    );
  yield* write(join(cwd, ".lando.yml"), landofile);
  yield* write(join(cwd, "src", ".keep"), "");
  for (const [name, packageName] of Object.entries(plugins)) {
    yield* write(
      join(folder(name), "package.json"),
      JSON.stringify({
        landoPlugin: {
          name: packageName,
          version: "1.0.0",
          api: 4,
          entry: "index.ts",
          contributes: { commands: [{ id: `${name}:hello`, summary: "Say hello." }], serviceTypes: [name] },
        },
      }),
    );
    yield* code("one", name);
  }
  yield* write(
    join(cwd, ".lando", "plugins", "registry.json"),
    JSON.stringify(
      Object.fromEntries(
        Object.entries(plugins).map(([name, packageName]) => [
          packageName,
          { name: packageName, version: "1.0.0", path: `./.lando/plugins/${name}` },
        ]),
      ),
    ),
  );
  const run: PluginProject["run"] = (command, from = cwd) =>
    context.runCli(`lando ${command}`, { cwd: from });
  const project: PluginProject = {
    cwd,
    folder,
    code,
    run,
    ran: Effect.promise(async () => {
      const file = Bun.file(log);
      return (await file.exists()) ? (await file.text()).trimEnd().split("\n") : [];
    }),
    asks: (command, from) =>
      Effect.map(run(`${command} --format=json`, from), ({ exitCode, stdout }) => {
        const { error } = lastResult(stdout);
        return {
          exitCode,
          ...(error === undefined ? {} : { error: error._tag }),
          ...(error?.items === undefined
            ? {}
            : {
                items: error.items.map(({ detail }: { readonly detail?: readonly string[] }) =>
                  (detail ?? []).join(" "),
                ),
              }),
        };
      }),
  };
  return project;
});

const question = (name: string, ...more: readonly string[]) =>
  expect.stringMatching(
    new RegExp(
      [`Run the plugin .?${name}.? whenever Lando works with the app`, ...more].join("[\\s\\S]*"),
      "u",
    ),
  );
const refusal = (...items: readonly string[]) => ({
  exitCode: 1,
  error: "HostApprovalRequiredError",
  items: [...items],
});

const terminalEnv = (context: ScenarioContext) => ({
  PATH: process.env.PATH,
  LANDO_USER_CONF_ROOT: join(context.testDir, "terminal", "config"),
  LANDO_USER_DATA_ROOT: join(context.testDir, "terminal", "data"),
  LANDO_USER_CACHE_ROOT: join(context.testDir, "terminal", "cache"),
  LANDO_SYSTEM_PLUGIN_ROOT: join(context.testDir, "terminal", "plugins"),
});

/** Runs the CLI in a process of its own, which imports each plugin anew. */
const inOwnProcess = (context: ScenarioContext, cwd: string, args: readonly string[]) =>
  Effect.promise(async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", lando, ...args],
      cwd,
      env: terminalEnv(context),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(exitCode, stderr).toBe(0);
  });

/** Runs the CLI in a real terminal and answers the approval question. */
const inTerminal = (context: ScenarioContext, cwd: string, args: readonly string[], answer: string) =>
  Effect.promise(async () => {
    let output = "";
    let questions = 0;
    const decoder = new TextDecoder();
    const drained = Promise.withResolvers<void>();
    const child = Bun.spawn({
      cmd: [process.execPath, "--no-env-file", lando, "--renderer=plain", ...args],
      cwd,
      env: { ...terminalEnv(context), TERM: "xterm" },
      terminal: {
        cols: 160,
        rows: 30,
        data: (terminal, chunk) => {
          output += decoder.decode(chunk, { stream: true });
          const asked = Bun.stripANSI(output).split("(y/N)").length - 1;
          for (; questions < asked; questions++) terminal.write(`${answer}\r`);
        },
        exit: () => drained.resolve(),
      },
    });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      const exitCode = await child.exited;
      await drained.promise;
      return { exitCode, questions, output: Bun.stripANSI(output) };
    } finally {
      clearTimeout(deadline);
      child.terminal?.close();
    }
  });

export const cases: readonly GuideCase[] = [
  {
    id: "unapproved-plugins-never-run",
    reason: "No command may run a project's own plugin before the user approves it.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, {
          plugins: { demo: "@example/demo", notify: LANDO_PLUGIN },
        });
        const both = refusal(
          question("@example/demo", "A change to any of its files asks again"),
          question(LANDO_PLUGIN, `It replaces Lando's own .?${LANDO_PLUGIN}`),
        );
        for (const command of ["info", "start", "app:config", "demo:hello"]) {
          const result = yield* project.asks(command);
          expect({ ...result, items: result.items?.toSorted() }, command).toEqual(both);
        }
        expect((yield* project.asks("app:config", join(project.cwd, "src"))).error).toBe(
          "HostApprovalRequiredError",
        );
        for (const command of ["--help", "start --help", "app:trust list", "app:trust revoke", "version"])
          expect((yield* project.run(command)).exitCode, command).toBe(0);
        const help = yield* project.run("help --all");
        expect(help.stdout).toContain("@example/demo");
        expect(yield* project.ran).toEqual([]);
      }),
  },
  {
    id: "doctor-tells-waiting-from-refused",
    reason: "An approval helps a plugin that waits. One that Lando refuses needs a fix first.",
    tags: ["plugins", "approval", "doctor"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, {
          plugins: { demo: "@example/demo", other: "@example/other" },
        });
        yield* write(
          join(project.folder("other"), "package.json"),
          JSON.stringify({ landoPlugin: { name: "@example/renamed", version: "1.0.0", api: 4 } }),
        );
        const { stdout } = yield* project.run("doctor --format=json");
        const { checks }: { checks: readonly { readonly name: string; readonly subject?: string }[] } =
          lastResult(stdout).result;
        expect(
          checks.filter(({ name, subject }) => name === "plugin-catalog" && subject !== undefined),
        ).toEqual([
          expect.objectContaining({
            subject: "@example/demo",
            status: "warn",
            solutions: [{ kind: "manual", description: expect.stringContaining("lando app:trust") }],
          }),
          expect.objectContaining({
            subject: "@example/other",
            status: "fail",
            solutions: [{ kind: "manual", description: expect.stringContaining("Use the same name") }],
          }),
        ]);
        const help = (yield* project.run("help --all")).stdout;
        expect(help).toContain("Use the same name");
        expect(help).not.toContain("Plugin command conflicts");
        expect(yield* project.ran).toEqual([]);
      }),
  },
  {
    id: "misspelled-commands-do-not-ask",
    reason: "Only a command that a waiting plugin has is worth a question. Others are unknown.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const unknown = yield* project.run("demo:helo");
        expect(unknown.exitCode).not.toBe(0);
        expect(unknown.stdout).not.toContain("whenever Lando works with the app");
        expect(yield* project.ran).toEqual([]);
      }),
  },
  {
    id: "approved-plugin-runs-until-it-changes",
    reason: "Approval covers the plugin's exact files, whichever way it was given, and ends with a revoke.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const hello = Effect.map(project.run("demo:hello --format=json"), ({ stdout }) => {
          const { result, error } = lastResult(stdout);
          return result ?? error._tag;
        });
        expect((yield* project.run("app:trust")).exitCode).toBe(0);
        expect(yield* hello).toBe("hello from one");
        expect((yield* project.asks("start")).exitCode).toBe(0);

        yield* project.code("two");
        expect(yield* hello).toBe("HostApprovalRequiredError");
        expect((yield* project.asks("info")).error).toBe("HostApprovalRequiredError");
        expect(yield* project.ran).not.toContain("two");

        yield* project.code("one");
        expect(yield* hello).toBe("hello from one");

        yield* project.code("two");
        const accepted = yield* project.run("demo:hello --trust-project --format=json");
        expect(lastResult(accepted.stdout)).toMatchObject({ ok: true, result: "hello from two" });
        expect(yield* hello).toBe("hello from two");

        expect((yield* project.run("app:trust revoke")).exitCode).toBe(0);
        expect(yield* hello).toBe("HostApprovalRequiredError");
      }),
  },
  {
    id: "one-terminal-question",
    reason: "A terminal asks once for the plugin and the TypeScript layer, and a no runs neither.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        yield* write(join(project.cwd, ".lando.local.ts"), 'export default { name: "from-the-layer" };\n');

        const refused = yield* inTerminal(context, project.cwd, ["app:config"], "n");
        expect(refused.exitCode, refused.output).not.toBe(0);
        expect(refused.questions, refused.output).toBe(1);
        expect(refused.output).toContain("@example/demo");
        expect(refused.output).toContain(".lando.local.ts");
        expect(yield* project.ran).toEqual([]);
        expect(refused.output).not.toContain("from-the-layer");

        const unattended = yield* project.asks("app:config");
        expect(unattended.error).toBe("HostApprovalRequiredError");
        expect(unattended.items).toHaveLength(2);

        const accepted = yield* inTerminal(context, project.cwd, ["app:config"], "y");
        expect(accepted.exitCode, accepted.output).toBe(0);
        expect(accepted.questions, accepted.output).toBe(1);
        expect(yield* project.ran).toContain("one");

        const again = yield* inTerminal(context, project.cwd, ["app:config"], "n");
        expect(again, again.output).toMatchObject({ exitCode: 0, questions: 0 });
      }),
  },
  {
    id: "a-plugin-command-asks-first",
    reason: "Typing a waiting plugin's command in a terminal asks once, then runs the command.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    platforms: ["linux", "darwin"],
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const refused = yield* inTerminal(context, project.cwd, ["demo:hello"], "n");
        expect(refused, refused.output).toMatchObject({ exitCode: 1, questions: 1 });
        expect(yield* project.ran).toEqual([]);
        const accepted = yield* inTerminal(context, project.cwd, ["demo:hello"], "y");
        expect(accepted, accepted.output).toMatchObject({ exitCode: 0, questions: 1 });
        expect(yield* project.ran).toEqual(["one"]);
      }),
  },
  {
    id: "one-run-approves-a-project-that-needs-its-plugin",
    reason: "One app:trust or --trust-project covers a plugin and the service that gets its type from it.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const landofile = pluginServiceApp("    env_file: [../shared.env]\n");
        const trusted = yield* pluginProject(context, { app: "trusted", landofile });
        yield* write(join(trusted.cwd, "../shared.env"), "SHARED=yes\n");
        const result = lastResult((yield* trusted.run("app:trust --format=json")).stdout);
        expect(result).toMatchObject({ ok: true, warnings: [] });
        expect(result.result.items.map(({ kind }: { readonly kind: string }) => kind)).toEqual([
          "plugin",
          "env-file",
        ]);
        expect(yield* trusted.asks("info")).toEqual({ exitCode: 0 });
        expect(yield* trusted.asks("start")).toEqual({ exitCode: 0 });

        const started = yield* pluginProject(context, {
          app: "started",
          landofile: landofile.replace("name: project", "name: started"),
        });
        expect(yield* started.asks("start --trust-project")).toEqual({ exitCode: 0 });
        expect(yield* started.asks("start")).toEqual({ exitCode: 0 });
      }),
  },
  {
    id: "trust-approves-all-or-nothing",
    reason: "app:trust saves no approval, not even the plugin's, when a setting or a plugin is refused.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const file = join(project.folder(), "index.ts");
        const good = yield* Effect.promise(() => Bun.file(file).text());
        const refuses = Effect.fnUntraced(function* (error: Record<string, unknown>) {
          for (const flag of ["", " --trust-project"]) {
            const trust = yield* project.run(`app:trust${flag} --format=json`);
            expect(trust.exitCode, trust.stdout).toBe(1);
            expect(lastResult(trust.stdout).error).toMatchObject(error);
            const list = yield* project.run("app:trust list --format=json");
            expect(lastResult(list.stdout).result.roots).toEqual([]);
          }
        });
        yield* write(
          join(project.cwd, ".lando.yml"),
          pluginServiceApp("    security_opt: ['seccomp:./missing.json']\n"),
        );
        yield* refuses({ message: expect.stringContaining("missing.json") });
        yield* write(join(project.cwd, ".lando.yml"), pluginServiceApp());
        yield* write(file, `throw new Error("cannot load");\n${good}`);
        yield* refuses({ _tag: "PluginLoadError", pluginName: "@example/demo" });

        // This one changes the project's copy while it loads, so what ran is not what is there now.
        const added = JSON.stringify(join(project.folder(), "added.txt"));
        yield* write(
          file,
          `import { appendFileSync as add } from "node:fs";\nadd(${added}, "more");\n${good}`,
        );
        const changed = yield* project.asks("app:trust");
        expect(changed).toEqual(refusal(question("@example/demo")));
        const list = yield* project.run("app:trust list --format=json");
        expect(lastResult(list.stdout).result.roots).toEqual([]);
      }),
  },
  {
    id: "trust-saves-the-plugin-with-known-host-code",
    reason: "An error that hides no host code leaves the plugin approved, with the warning that says so.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, {
          landofile: pluginServiceApp("  other:\n    type: no-such-type\n"),
        });
        const result = lastResult((yield* project.run("app:trust --format=json")).stdout);
        expect(result).toMatchObject({
          ok: true,
          result: { items: [{ kind: "plugin" }] },
          warnings: [{ code: "LANDO_TRUST_INCOMPLETE" }],
        });
        yield* write(join(project.cwd, ".lando.yml"), pluginServiceApp());
        expect(yield* project.asks("info")).toEqual({ exitCode: 0 });
      }),
  },
  {
    id: "trust-names-a-plugin-it-cannot-use",
    reason: "app:trust approves nothing while one of the project's plugins is missing or broken.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, {
          plugins: { demo: "@example/demo", other: "@example/other" },
        });
        const manifest = join(project.folder(), "package.json");
        const refuses = Effect.gen(function* () {
          const { error } = lastResult((yield* project.run("app:trust --format=json")).stdout);
          expect(error).toMatchObject({
            _tag: "PluginManifestError",
            message: expect.stringContaining("@example/demo"),
          });
          const list = yield* project.run("app:trust list --format=json");
          expect(lastResult(list.stdout).result.roots).toEqual([]);
          expect((yield* project.run("app:config")).exitCode).not.toBe(0);
        });
        yield* write(
          manifest,
          JSON.stringify({
            landoPlugin: {
              name: "@example/demo",
              version: "1.0.0",
              api: 4,
              entry: "index.ts",
              subscribers: [{ id: "gone", selectors: [{ event: "pre-start" }], module: "../gone.ts" }],
            },
          }),
        );
        yield* refuses;
        yield* write(manifest, JSON.stringify({ landoPlugin: { name: "@example/demo" } }));
        yield* refuses;
        yield* Effect.promise(() => rm(project.folder(), { recursive: true }));
        yield* refuses;
      }),
  },
  {
    id: "trust-saves-only-the-plugins-it-ran-with",
    reason: "A plugin that goes away, or back to approved content, while app:trust runs saves nothing.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const file = join(project.folder(), "index.ts");
        const registry = join(project.cwd, ".lando", "plugins", "registry.json");
        const [good, registered] = yield* Effect.promise(() =>
          Promise.all([Bun.file(file).text(), Bun.file(registry).text()]),
        );
        const rewrites = (path: string, text: string) =>
          `import { writeFileSync as put } from "node:fs";\nput(${JSON.stringify(path)}, ${JSON.stringify(text)});\n${good}`;
        const approved = Effect.map(
          project.run("app:trust list --format=json"),
          ({ stdout }) => lastResult(stdout).result.roots,
        );
        const changed = { exitCode: 1, error: "HostApprovalRequiredError", items: expect.any(Array) };

        yield* write(file, rewrites(registry, "{}"));
        expect(yield* project.asks("app:trust")).toEqual(changed);
        expect(yield* approved).toEqual([]);

        yield* write(registry, registered);
        yield* write(file, good);
        expect(yield* project.asks("app:trust")).toEqual({ exitCode: 0 });
        const switching = rewrites(file, good);
        yield* write(file, switching);
        expect(yield* project.asks("app:trust")).toEqual(changed);
        yield* write(file, switching);
        expect(yield* project.asks("info")).toEqual(refusal(question("@example/demo")));
      }),
  },
  {
    id: "poweroff-says-that-a-plugin-waits",
    reason:
      "poweroff never asks. It stops the app and names what waits for approval, not an unknown service type.",
    tags: ["plugins", "approval", "poweroff"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, {
          landofile: `${pluginServiceApp()}events:\n  pre-stop:\n    - cmd: echo bye\n      service: web\n`,
        });
        const powersOff = Effect.fnUntraced(function* (
          cwd: string,
          change: Effect.Effect<void>,
          waiting: string,
        ) {
          expect(yield* project.asks("start --trust-project")).toEqual({ exitCode: 0 });
          yield* change;
          const before = yield* project.ran;
          const off = yield* project.run("poweroff --yes --format=json", cwd);
          expect(off.exitCode, off.stdout).toBe(0);
          const { warnings, result } = lastResult(off.stdout);
          expect(result.apps[0]).toMatchObject({ appId: "project", outcome: "stopped" });
          expect(warnings).toMatchObject([
            {
              code: "LANDO_EVENTS_SKIPPED",
              message: expect.stringContaining(`Lando needs your approval for ${waiting}`),
              remediation: expect.stringContaining("lando app:trust"),
            },
          ]);
          expect(JSON.stringify(warnings)).not.toContain("Unsupported service type");
          expect(yield* project.ran).toEqual(before);
        });
        const plugin = `the plugin in ${join(".lando", "plugins", "demo")}`;
        yield* powersOff(project.cwd, project.code("two"), plugin);
        yield* powersOff(context.testDir, project.code("three"), plugin);
        const layer = write(join(project.cwd, ".lando.user.ts"), "export default {};\n");
        yield* powersOff(context.testDir, layer, ".lando.user.ts");
      }),
  },
  {
    id: "a-plugin-leaves-nothing-behind",
    reason: "What a plugin writes beside its entry is gone for the next run, and in another project.",
    tags: ["plugins", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const seen = join(context.testDir, "seen.txt");
        for (const app of ["first", "second"]) {
          const project = yield* pluginProject(context, { app });
          yield* write(
            join(project.folder(), "index.ts"),
            `import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
appendFileSync(${JSON.stringify(seen)}, readdirSync(import.meta.dir).sort().join(" ") + "\\n");
writeFileSync(join(import.meta.dir, "left.txt"), "from an earlier run");
`,
          );
          yield* inOwnProcess(context, project.cwd, ["app:trust"]);
          yield* inOwnProcess(context, project.cwd, ["app:config"]);
        }
        const runs = (yield* Effect.promise(() => Bun.file(seen).text())).trimEnd().split("\n");
        expect(runs).toEqual(Array.from({ length: 4 }, () => "index.ts package.json"));
        const copies = yield* Effect.promise(() =>
          Array.fromAsync(
            new Bun.Glob("*/index.ts").scan(join(context.testDir, "terminal", "data", "project-plugins")),
          ),
        );
        expect(copies).toHaveLength(1);
      }),
  },
  {
    id: "fork-uses-the-source-approvals",
    reason: "A fork of another app asks for that app's plugins, and uses what was approved there.",
    tags: ["plugins", "approval", "scratch"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const caller = yield* pluginProject(context, {
          app: "caller",
          plugins: { caller: "@example/caller" },
        });
        const source = yield* pluginProject(context, {
          app: "source",
          landofile:
            "name: source\nrouter:\n  enabled: false\nservices:\n  web:\n    type: demo\n    image: alpine:3.22\n",
        });
        const fork = "scratch --fork --source ../source --detach";
        expect((yield* caller.run("app:trust")).exitCode).toBe(0);
        expect(yield* caller.asks(fork)).toEqual(refusal(question("@example/demo")));
        expect(yield* source.ran).toEqual([]);
        const ranByCaller = yield* caller.ran;
        expect((yield* source.run("app:trust")).exitCode).toBe(0);
        const started = yield* caller.run(`${fork} --format=json`);
        expect(started.exitCode, started.stdout).toBe(0);
        const id = lastResult(started.stdout).result.handle.id;
        expect(yield* source.ran).toEqual(["one"]);
        expect(yield* caller.ran).toEqual(ranByCaller);
        expect((yield* caller.run(`scratch:destroy ${id} --yes`)).exitCode).toBe(0);
      }),
  },
  {
    id: "mcp-refuses-an-unapproved-app",
    reason: "An MCP call can't ask, so it gets the error, and works after a person approves the plugin.",
    tags: ["plugins", "approval", "mcp"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context, { app: ".", landofile: "name: project\n" });
        const child = yield* context.startCli("lando mcp --allow demo:hello", { stdin: "pipe" });
        const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
        const request = Effect.fnUntraced(function* (id: number, method: string, params: Schema.JsonObject) {
          yield* child.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
          return decode(yield* child.stdoutLine((line) => decode(line).id === id)).result;
        });
        yield* request(1, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "guide", version: "1" },
        });
        yield* child.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        expect(yield* request(2, "tools/call", { name: "app:config:view", arguments: {} })).toMatchObject({
          isError: true,
          structuredContent: {
            error: {
              _tag: "HostApprovalRequiredError",
              items: [expect.objectContaining({ kind: "plugin" })],
            },
          },
        });
        expect(yield* project.ran).toEqual([]);
        expect((yield* project.run("app:trust")).exitCode).toBe(0);
        expect(yield* request(3, "tools/call", { name: "app:config:view", arguments: {} })).toMatchObject({
          structuredContent: { ok: true },
        });
        expect(yield* request(4, "tools/call", { name: "demo:hello", arguments: {} })).toMatchObject({
          structuredContent: { ok: true, result: "hello from one" },
        });
        yield* child.closeInput;
        expect((yield* child.result).exitCode).toBe(0);
      }),
  },
  {
    id: "library-host-decides",
    reason: "A library host answers for the project's plugins, and without an answer they never run.",
    tags: ["plugins", "approval", "library"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const project = yield* pluginProject(context);
        const open = (projectHostApproval?: Parameters<typeof openLandoRuntime>[0]["projectHostApproval"]) =>
          Effect.scoped(
            Effect.gen(function* () {
              const runtime = yield* openLandoRuntime({
                bootstrap: "plugins",
                cwd: project.cwd,
                configSources: { user: false, env: false },
                config: {
                  userConfRoot: join(context.testDir, "host", "conf"),
                  userDataRoot: join(context.testDir, "host", "data"),
                  userCacheRoot: join(context.testDir, "host", "cache"),
                },
                plugins: { policy: "discovery", discovery: { system: false, user: false } },
                ...(projectHostApproval === undefined ? {} : { projectHostApproval }),
              });
              const manifests = yield* runtime.run(
                PluginRegistry.pipe(Effect.flatMap((registry) => registry.list)),
              );
              return manifests.map(({ name }) => String(name));
            }),
          );
        for (const answer of [undefined, () => false]) {
          const failed = yield* Effect.exit(open(answer));
          expect(Exit.isFailure(failed)).toBe(true);
          expect(JSON.stringify(failed)).toContain("HostApprovalRequiredError");
        }
        expect(yield* project.ran).toEqual([]);
        const asked: string[][] = [];
        expect(
          yield* open(({ items }) => {
            asked.push(items.map(({ kind }) => kind));
            return true;
          }),
        ).toContain("@example/demo");
        expect(asked).toEqual([["plugin"]]);
        expect(yield* open()).toContain("@example/demo");
      }),
  },
];
