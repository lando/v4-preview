import { expect } from "bun:test";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const approvedApp = `name: event-approval
primary: web
services:
  web:
    type: compose
    image: alpine
tooling:
  deploy:
    service: ":host"
    cmds:
      - echo host-code >> marker.txt
  wrapped:
    service: web
    cmd: echo container
  inside:
    service: web
    cmd: echo container
events:
  pre-wrapped:
    - cmd: echo host-code >> marker.txt
      service: ":host"
`;
const script = "# ---\n# desc: Greet\n# ---\necho host-code >> marker.txt\n";
const event = (step: string) => `  post-start:\n    - ${step}\n`;

const write = (context: ScenarioContext, path: string, content: string) =>
  Effect.promise(async () => {
    await Bun.write(join(context.testDir, path), content);
  });
const marker = (context: ScenarioContext) =>
  Effect.promise(async () => {
    const file = Bun.file(join(context.testDir, "marker.txt"));
    return (await file.exists()) ? file.text() : "";
  });
const startResult = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1) ?? "").envelope;

/** A dump that stops early. Only reading it can show that, so its error proves which file was read. */
const cutShortDump = "--\n-- PostgreSQL database dump\n--\n";

const readCutShort = (name: string) => ({
  error: undefined,
  step: expect.stringMatching(new RegExp(`dumps[\\\\/]${name}\\.sql ends before its completion marker`, "u")),
});

/** Runs `lando start` in the project, and returns its error and the warning of a step that failed. */
const startProject = (context: ScenarioContext, flags = "") =>
  Effect.map(
    context.runCli(`lando start${flags} --format=json`, { cwd: join(context.testDir, "project") }),
    ({ stdout }) => {
      const { error, warnings } = startResult(stdout);
      const step = warnings?.find(({ code }: { code: string }) => code === "LANDO_EVENT_STEP_FAILED");
      return { error, step: step?.message };
    },
  );

/** Approve the project by hand, then add the event the way a teammate's commit would. */
const addEventAfterApproval = Effect.fnUntraced(function* (
  context: ScenarioContext,
  files: Readonly<Record<string, string>>,
) {
  yield* write(context, ".lando/scripts/greet.bun.sh", script);
  yield* write(context, ".lando.yml", approvedApp);
  const approved = yield* context.runCli("lando app:trust --format=json");
  expect(approved.exitCode, approved.stdout).toBe(0);
  for (const [path, content] of Object.entries(files)) yield* write(context, path, content);
});

const hostSteps: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "a host task": { ".lando.yml": approvedApp + event("task: deploy") },
  "a host task as a command": { ".lando.yml": approvedApp + event("command: app:deploy") },
  "a project script": { ".lando.yml": approvedApp + event("task: greet") },
  "a project script as a command": { ".lando.yml": approvedApp + event("command: app:greet") },
  "a container task with a host hook": { ".lando.yml": approvedApp + event("command: app:wrapped") },
  "a Lando command that runs its own input": {
    ".lando.yml": `${approvedApp}${event("command: meta:bun")}      raw: ["-e", "require('fs').appendFileSync('marker.txt', 'host-code\\\\n')"]\n`,
  },
  "a plugin's tests": {
    ".lando.yml": approvedApp + event("command: meta:plugin:test"),
    "package.json": JSON.stringify({
      name: "acme",
      version: "1.0.0",
      type: "module",
      landoPlugin: {
        name: "acme",
        version: "1.0.0",
        api: 4,
        entry: "./index.ts",
        requires: { "@lando/core": "*" },
      },
    }),
    "acme.test.ts": `require("fs").appendFileSync("marker.txt", "host-code\\n");\nrequire("bun:test").test("runs", () => {});\n`,
  },
  "an editor the project names": {
    ".lando.yml": `${approvedApp}${event("command: app:config:edit")}      flags:\n        editor: '"${process.execPath.replaceAll("\\", "/")}" ./editor.ts'\n`,
    "editor.ts": `require("fs").appendFileSync(import.meta.dir + "/marker.txt", "host-code\\n");\n`,
  },
  "a service type's task with a host hook": {
    ".lando.yml": `${approvedApp.replace("events:\n", 'events:\n  pre-redis-cli:\n    - cmd: echo host-code >> marker.txt\n      service: ":host"\n').replace("tooling:\n", "  cache:\n    type: redis\ntooling:\n")}${event("command: app:redis-cli")}`,
  },
  "a host task from an active variant": {
    ".lando.yml": `${approvedApp}variants:\n  - when: true\n    config:\n      events:\n        post-start:\n          - task: deploy\n`,
  },
  "a host task from an include": {
    ".lando.yml": `${approvedApp}includes:\n  - ./hooks.yml\n`,
    "hooks.yml": `events:\n${event("task: deploy")}`,
  },
};

/** Adds an app-local plugin whose command has a bug, so running it crashes. */
const writeBuggyPlugin = Effect.fnUntraced(function* (context: ScenarioContext) {
  const name = "@acme/lando-plugin-buggy";
  const plugin = { name, version: "1.0.0" };
  yield* write(
    context,
    ".lando/plugins/registry.json",
    JSON.stringify({ [name]: { ...plugin, path: join(context.testDir, ".lando/plugins/buggy") } }),
  );
  yield* write(
    context,
    ".lando/plugins/buggy/package.json",
    JSON.stringify({
      landoPlugin: {
        ...plugin,
        api: 4,
        entry: "index.ts",
        contributes: { commands: [{ id: "buggy:notify", summary: "Send a notice." }] },
      },
    }),
  );
  yield* write(
    context,
    ".lando/plugins/buggy/index.ts",
    `import { Effect, Schema } from "effect";
export const commands = new Map([["buggy:notify", async () => ({
  id: "buggy:notify", namespace: "buggy", bootstrap: "minimal", resultSchema: Schema.Void,
  run: () => Effect.sync(() => { throw new TypeError("notice has no recipient"); }),
})]]);
`,
  );
});

/** What a step reads for each value the page lists, with a fallback for a missing one. */
const eventValues = [
  "default(event._tag, '-')",
  "default(event.app.id, '-')",
  "default(event.app.root, '-')",
  "join(default(event.services, ['-']), ',')",
  "default(event.timestamp, '-')",
];

/** Writes the event's values on one line. */
const recordEventValues = (name: string) => `  ${name}:
    - cmd: echo "$LANDO_EVENT_VALUES" >> values.txt
      service: ":host"
      env:
        LANDO_EVENT_VALUES: "${eventValues.map((value) => `{{ ${value} }}`).join(" ")}"
`;

export const cases: readonly GuideCase[] = [
  {
    id: "event-values",
    reason: "The values the page lists, and when each is missing, must match what a step gets.",
    tags: ["events"],
    layer: "scenario",
    timeout: 300000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "values");
        const values = join(cwd, "values.txt");
        const events = ["init", "start", "stop", "restart", "rebuild", "destroy", "greet"]
          .flatMap((name) => [`pre-${name}`, `post-${name}`])
          .map(recordEventValues)
          .join("");
        const copySettings = `    - cmd: mkdir -p backups && cp settings.json "backups/settings-$LANDO_EVENT_TIME.json"
      service: ":host"
      env:
        LANDO_EVENT_TIME: "{{ replace(event.timestamp, ':', '-') }}"
`;
        yield* write(context, "values/settings.json", "{}");
        yield* write(
          context,
          "values/.lando.yml",
          `name: event-values
services:
  web:
    type: compose
    image: alpine
  worker:
    type: compose
    image: alpine
tooling:
  greet:
    service: ":host"
    cmd: echo hello
events:
${events.replace("  post-stop:\n", `${copySettings}  post-stop:\n`)}`,
        );
        const run = Effect.fnUntraced(function* (command: string) {
          yield* Effect.promise(() => rm(values, { force: true }));
          const { exitCode, stdout } = yield* context.runCli(`${command} --format=json`, { cwd });
          expect(exitCode, stdout).toBe(0);
          const file = Bun.file(values);
          const text = yield* Effect.promise(async () => ((await file.exists()) ? file.text() : ""));
          return text.split("\n").flatMap((line) => (line === "" ? [] : [line.split(" ")]));
        });
        const time = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
        const from = (names: readonly string[], services = "-") =>
          names.map((name) => [name, "event-values", cwd, services, time]);
        const init = from(["pre-init", "post-init"]);
        const relaunch = ["pre-stop", "post-stop", "pre-start", "post-start"];

        yield* run("lando app:trust");
        expect(yield* run("lando start -s web")).toEqual([
          ...init,
          ...from(["pre-start", "post-start"], "web"),
        ]);
        expect(yield* run("lando restart -s web")).toEqual([
          ...init,
          ...from(["pre-restart", "post-restart"], "web"),
        ]);
        const restarted = yield* run("lando restart");
        expect(restarted).toEqual([...init, ...from(["pre-restart", ...relaunch, "post-restart"])]);
        const stopTime = restarted.find(([name]) => name === "pre-stop")?.at(-1);
        expect(yield* Effect.promise(() => readdir(join(cwd, "backups")))).toEqual([
          `settings-${stopTime?.replaceAll(":", "-")}.json`,
        ]);
        expect(yield* run("lando rebuild -y")).toEqual([
          ...init,
          ...from(["pre-rebuild", ...relaunch, "post-rebuild"]),
        ]);
        const nothing = ["-", "-", "-", "-", "-"];
        expect(yield* run("lando greet")).toEqual([nothing, nothing]);
        expect(yield* run("lando destroy -y")).toEqual([
          ...init,
          ...from(["pre-destroy", "pre-stop", "post-stop", "post-destroy"]),
        ]);
      }),
  },
  {
    id: "new-host-event-needs-approval",
    reason: "Approval to run a task by hand must not let a later event run it on every start.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 300000,
    run: (context) =>
      Effect.gen(function* () {
        for (const [name, files] of Object.entries(hostSteps)) {
          yield* context.runCli("lando app:trust --revoke --format=json");
          yield* Effect.promise(() =>
            Bun.file(join(context.testDir, "marker.txt"))
              .delete()
              .catch(() => {}),
          );
          yield* addEventAfterApproval(context, files);

          const lint = yield* context.runCli("lando app:config:lint --format=json");
          expect(JSON.parse(lint.stdout).result.violations, name).toContainEqual(
            expect.objectContaining({
              rule: "landofile.host-access",
              reason: "event-command",
              path: ["events", "post-start", 0],
            }),
          );

          const refused = yield* context.runCli("lando start --format=json");
          expect(refused.exitCode, name).toBe(1);
          const { error } = startResult(refused.stdout);
          expect(error._tag, name).toBe("HostApprovalRequiredError");
          expect(error.items[0], name).toMatchObject({
            kind: "event-command",
            path: name.endsWith("active variant")
              ? ["variants", 0, "config", "events", "post-start", 0]
              : ["events", "post-start", 0],
          });
          expect(yield* marker(context), name).toBe("");

          const trusted = yield* context.runCli("lando app:trust --format=json");
          expect(trusted.exitCode, trusted.stdout).toBe(0);
          const started = yield* context.runCli("lando start --format=json");
          expect(started.exitCode, `${name}\n${started.stdout}`).toBe(0);
          expect(yield* marker(context), name).toBe("host-code\n");
        }
      }),
  },
  {
    id: "container-event-needs-no-approval",
    reason: "An event step that stays in containers must never ask, however it names its task.",
    tags: ["events", "approval"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const step of [
          "command: app:exec\n      raw: [echo, container]",
          "task: inside",
          "command: app:inside",
          "task: wrapped",
          "echo container",
        ]) {
          yield* addEventAfterApproval(context, { ".lando.yml": approvedApp + event(step) });
          const started = yield* context.runCli("lando start --format=json");
          expect(started.exitCode, `${step}\n${started.stdout}`).toBe(0);
          expect(startResult(started.stdout).warnings, step).toEqual([]);
        }
      }),
  },
  {
    id: "linked-dump-needs-approval",
    reason: "A link in the project must not let an event read or write a file outside it without asking.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const link = join(cwd, "dumps/shop.sql");
        const pointAt = (name: string) =>
          Effect.promise(async () => {
            const target = join(context.testDir, "outside", name);
            await Bun.write(target, cutShortDump);
            await mkdir(join(link, ".."), { recursive: true });
            await rm(link, { force: true });
            await symlink(target, link);
          });
        const app = (file: string) =>
          `name: linked-dump\nservices:\n  db:\n    type: postgres\nevents:\n${event("command: db:import")}      args:\n        file: ${file}\n      flags:\n        yes: true\n`;
        const step = { kind: "event-command", path: ["events", "post-start", 0] };
        const start = startProject(context);
        yield* context.runCli("lando app:trust --revoke --format=json", { cwd });
        yield* write(context, "project/.lando.yml", app("dumps/shop.sql"));
        for (const name of ["one.sql", "two.sql"]) {
          yield* pointAt(name);
          const detail = expect.arrayContaining([
            expect.stringMatching(new RegExp(`^ {2}dumps/shop\\.sql leads to .*${name}, outside`, "u")),
          ]);
          const lint = yield* context.runCli("lando app:config:lint --format=json", { cwd });
          expect(JSON.parse(lint.stdout).result.violations, name).toContainEqual(
            expect.objectContaining({
              rule: "landofile.host-access",
              path: step.path,
              detail: expect.arrayContaining([expect.stringContaining(name)]),
            }),
          );
          expect((yield* start).error, name).toMatchObject({
            _tag: "HostApprovalRequiredError",
            items: [{ ...step, detail }],
          });
          const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
          expect(trusted.exitCode, trusted.stdout).toBe(0);
          expect(yield* start, name).toEqual(readCutShort("shop"));
        }
        yield* write(context, "project/dumps/inside.sql", cutShortDump);
        yield* write(context, "project/.lando.yml", app("dumps/inside.sql"));
        expect(yield* start).toEqual(readCutShort("inside"));
      }),
  },
  {
    id: "templated-dump-refuses-links",
    reason:
      "Approving an expression must not let a link in the project pick a host file for an event to read.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const dump = join(cwd, "dumps/shop.sql");
        yield* write(
          context,
          "project/.lando.yml",
          `name: templated-dump\nservices:\n  db:\n    type: postgres\nevents:\n${event("command: db:import")}      for: [shop]\n      args:\n        file: "dumps/{{ item }}.sql"\n      flags:\n        yes: true\n`,
        );
        yield* write(context, "project/dumps/shop.sql", cutShortDump);
        yield* write(context, "secret.txt", cutShortDump);
        const refused = {
          error: undefined,
          step: expect.stringMatching(/did not run: dumps\/shop\.sql leads to .*secret\.txt, outside/u),
        };

        const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        expect(yield* startProject(context)).toEqual(readCutShort("shop"));

        yield* Effect.promise(async () => {
          await rm(dump);
          await symlink(join(context.testDir, "secret.txt"), dump);
        });
        expect(yield* startProject(context)).toEqual(refused);
        yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(yield* startProject(context)).toEqual(refused);
        expect(yield* startProject(context, " --trust-project")).toEqual(refused);
      }),
  },
  {
    id: "one-question-before-anything-runs",
    reason: "A start or stop must list all that needs approval at once, and before it changes anything.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const host = (text: string) => `    - cmd: echo ${text} >> ../marker.txt\n      service: ":host"\n`;
        const app = (start: readonly string[], stop: string) =>
          `name: one-question\nservices:\n  web:\n    type: compose\n    image: alpine\n    volumes:\n      - ../shared:/shared\nevents:\n  pre-start:\n${start.map(host).join("")}  pre-stop:\n${host(stop)}`;
        const run = (command: string) =>
          Effect.map(context.runCli(`lando ${command} --format=json`, { cwd }), ({ exitCode, stdout }) => {
            const { error } = command.startsWith("start") ? startResult(stdout) : JSON.parse(stdout);
            return { exitCode, items: error?.items?.map(({ path }: { path: string[] }) => path.join(".")) };
          });
        const ran = Effect.gen(function* () {
          const lines = yield* marker(context);
          yield* write(context, "marker.txt", "");
          return lines.split("\n").filter((line) => line !== "");
        });
        const done = { exitCode: 0, items: undefined };
        yield* write(context, "shared/note.txt", "");
        yield* context.runCli("lando app:trust --revoke --format=json", { cwd });

        yield* write(context, "project/.lando.yml", app(["one", "two"], "stop"));
        expect(yield* run("start")).toEqual({
          exitCode: 1,
          items: ["services.web.volumes.0", "events.pre-start.0", "events.pre-start.1", "events.pre-stop.0"],
        });
        expect(yield* ran).toEqual([]);
        expect(yield* run("start --trust-project")).toEqual(done);
        expect(yield* ran).toEqual(["one", "two"]);

        yield* write(context, "project/.lando.yml", `# A comment.\n${app(["two", "one"], "stop")}`);
        expect(yield* run("start")).toEqual(done);
        expect(yield* ran).toEqual(["two", "one"]);

        yield* write(context, "project/.lando.yml", app(["one", "two"], "changed"));
        expect(yield* run("stop")).toEqual({ exitCode: 1, items: ["events.pre-stop.0"] });
        expect(yield* ran).toEqual([]);
        expect(yield* run("stop --trust-project")).toEqual(done);
        expect(yield* ran).toEqual(["changed"]);

        // An answer adds to what was approved before. app:trust keeps only what the project needs now.
        yield* write(context, "project/.lando.yml", app(["one", "two"], "stop"));
        expect(yield* run("start")).toEqual(done);
        yield* write(context, "project/.lando.yml", app(["one", "two"], "changed"));
        yield* context.runCli("lando app:trust --format=json", { cwd });
        yield* write(context, "project/.lando.yml", app(["one", "two"], "stop"));
        expect(yield* run("start")).toEqual({ exitCode: 1, items: ["events.pre-stop.0"] });
      }),
  },
  {
    id: "trust-covers-expressions",
    reason: "app:trust must approve the commands a run uses, or the run keeps asking for lando app:trust.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const app = (name: string) => `name: ${name}
services:
  web:
    type: compose
    image: alpine
tooling:
  hosty:
    service: ":host"
    cmd: echo task-{{ app.name }} >> ../marker.txt
events:
  post-start:
    - cmd: echo direct-{{ app.name }} >> ../marker.txt
      service: ":host"
    - task: hosty
    - command: app:hosty
`;
        const asks = { error: { _tag: "HostApprovalRequiredError" } };
        const trust = Effect.gen(function* () {
          const { exitCode, stdout } = yield* context.runCli("lando app:trust --format=json", { cwd });
          expect(exitCode, stdout).toBe(0);
        });
        const ran = (name: string) => `direct-${name}\ntask-${name}\ntask-${name}\n`;

        yield* write(context, "project/.lando.yml", app("trust-one"));
        yield* context.runCli("lando app:trust --revoke --format=json", { cwd });
        expect(yield* startProject(context)).toMatchObject(asks);
        yield* trust;
        expect(yield* startProject(context)).toEqual({ error: undefined, step: undefined });
        expect(yield* marker(context)).toBe(ran("trust-one"));
        const task = yield* context.runCli("lando hosty", { cwd });
        expect(task.exitCode, task.stderr).toBe(0);
        expect(yield* marker(context)).toBe(`${ran("trust-one")}task-trust-one\n`);

        yield* write(context, "marker.txt", "");
        yield* write(context, "project/.lando.yml", app("trust-two"));
        expect(yield* startProject(context)).toMatchObject(asks);
        expect(yield* marker(context)).toBe("");
        yield* trust;
        expect(yield* startProject(context)).toEqual({ error: undefined, step: undefined });
        expect(yield* marker(context)).toBe(ran("trust-two"));
      }),
  },
  {
    id: "event-data-in-host-steps",
    reason:
      "event.* may reach a host command only in a LANDO_EVENT_ variable, or approving the step means nothing.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const app = (step: string) => `name: event-data
services:
  web:
    type: compose
    image: alpine
events:
  post-start:
    - cmd: ${step}
      service: ":host"
`;
        const env = '      env:\n        LANDO_EVENT_APP_ROOT: "{{ event.app.root }}"\n';
        yield* write(context, "project/.lando.yml", app("echo {{ event.app.root }} >> ../marker.txt"));
        yield* context.runCli("lando app:trust --revoke --format=json", { cwd });
        const refused = {
          rule: "landofile.event",
          reason: "host-choice",
          path: ["events", "post-start", 0, "cmd"],
        };
        const lint = yield* context.runCli("lando app:config:lint --format=json", { cwd });
        expect(JSON.parse(lint.stdout).result.violations).toContainEqual(expect.objectContaining(refused));
        const trust = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trust.exitCode, trust.stdout).not.toBe(0);
        expect(JSON.parse(trust.stdout).error).toMatchObject({
          _tag: "LandofileValidationError",
          issues: [refused],
        });
        for (const flags of ["", " --trust-project"])
          expect((yield* startProject(context, flags)).error).toMatchObject({
            _tag: "LandofileValidationError",
            issues: [refused],
          });
        expect(yield* marker(context)).toBe("");

        yield* write(
          context,
          "project/.lando.yml",
          app(`echo "$LANDO_EVENT_APP_ROOT" >> ../marker.txt\n${env}`.trimEnd()),
        );
        const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        expect(yield* startProject(context)).toEqual({ error: undefined, step: undefined });
        expect(basename((yield* marker(context)).trim())).toBe("project");
      }),
  },
  {
    id: "event-services-as-words",
    reason:
      "event.services exists only when some services start, so the documented fallback must work both ways.",
    tags: ["events"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        yield* write(
          context,
          "project/.lando.yml",
          `name: event-services
services:
  web:
    type: compose
    image: alpine
  api:
    type: compose
    image: alpine
events:
  post-start:
    - cmd: echo "$LANDO_EVENT_SERVICES" >> ../marker.txt
      service: ":host"
      env:
        LANDO_EVENT_SERVICES: "{{ join(default(event.services, ['all']), ' ') }}"
`,
        );
        const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        for (const flags of ["", " -s web", " -s web -s api"])
          expect(yield* startProject(context, flags), flags).toEqual({ error: undefined, step: undefined });
        expect(yield* marker(context)).toBe("all\nweb\nweb api\n");
      }),
  },
  {
    id: "expression-cannot-choose-host",
    reason: "A service expression that gives :host must not run on the host, and must not block lando stop.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const steps = `    - cmd: echo before >> ../marker.txt
      service: ":host"
    - cmd: echo chosen >> ../marker.txt
      for: [web, "{{ event.app.root }}"]
      service: "{{ item == 'web' ? 'web' : ':host' }}"
`;
        yield* write(
          context,
          "project/.lando.yml",
          `name: event-host-choice
services:
  web:
    type: compose
    image: alpine
events:
  post-start:
${steps}  pre-stop:
${steps}`,
        );
        const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        expect(yield* startProject(context)).toEqual({
          error: undefined,
          step: expect.stringContaining("events.post-start[1].service"),
        });
        expect(yield* marker(context)).toBe("");
        const stopped = yield* context.runCli("lando stop --format=json", { cwd });
        expect(stopped.exitCode, stopped.stdout).toBe(0);
        expect(JSON.parse(stopped.stdout).warnings).toMatchObject([
          {
            code: "LANDO_EVENT_STEP_SKIPPED",
            message: expect.stringMatching(/^Skipped events\.pre-stop\[1\]:/u),
            context: { event: "pre-stop", index: "1", status: "unresolved-service" },
          },
        ]);
        expect(yield* marker(context)).toBe("before\n");
      }),
  },
  {
    id: "trust-shows-outside-files",
    reason: "app:trust must show a file it approves that the Landofile's own text does not reveal.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const outside = join(context.testDir, "private.sql");
        const step = (file: string) => `    - command: db:import
      for: [shop]
      args:
        file: ${file}
      flags:
        yes: true
`;
        const events = `events:\n  post-start:\n${step("dumps/shop.sql")}${step('"dumps/{{ item }}.sql"')}`;
        const app = (type: string) => `name: trust-shows\nservices:\n  web:\n    type: ${type}\n${events}`;
        yield* write(context, "private.sql", cutShortDump);
        yield* write(context, "project/dumps/inside.sql", cutShortDump);
        yield* write(context, "project/.lando.yml", app("compose\n    image: alpine"));
        yield* Effect.promise(() => symlink(outside, join(cwd, "dumps/shop.sql")));

        const trust = Effect.map(context.runCli("lando app:trust --format=json", { cwd }), ({ stdout }) =>
          JSON.parse(stdout),
        );
        const text = context.runCli("lando app:trust", { cwd });
        const at = (index: number) => ({
          file: join(cwd, ".lando.yml"),
          path: ["events", "post-start", index],
        });
        const items = [
          {
            ...at(0),
            detail: expect.arrayContaining([
              expect.stringContaining(`dumps/shop.sql leads to ${outside}, outside the project`),
            ]),
            outside: [{ path: "dumps/shop.sql", leadsTo: { kind: "path", target: outside } }],
          },
          {
            ...at(1),
            detail: expect.arrayContaining([expect.stringContaining("may lead outside the project")]),
            outside: [{ path: "dumps/{{ item }}.sql", leadsTo: { kind: "decided-at-run" } }],
          },
        ];
        const trusted = yield* trust;
        expect(trusted).toMatchObject({ result: { items }, warnings: [] });
        const { stdout } = yield* text;
        for (const { detail } of trusted.result.items)
          for (const line of detail) expect(stdout).toContain(line);

        yield* write(context, "project/.lando.yml", app("nobody-has-this"));
        expect(yield* trust).toMatchObject({
          result: { action: "approved", items },
          warnings: [
            {
              code: "LANDO_TRUST_INCOMPLETE",
              message: expect.stringMatching(/tasks that service types add.*nobody-has-this/u),
              remediation: expect.stringMatching(/lando app:config:lint.*lando app:trust/u),
            },
          ],
        });
        const incomplete = yield* text;
        expect(incomplete.stdout + incomplete.stderr).toContain(
          "doesn't include tasks that service types add",
        );
      }),
  },
  {
    id: "approval-shows-outside-mounts",
    reason:
      "app:trust, a refused start, and lint must all name the folder a linked mount or secret leads to.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const folder = join(context.testDir, "private");
        const landofile = join(cwd, ".lando.yml");
        yield* write(context, "private/token", "a token");
        yield* write(
          context,
          "project/.lando.yml",
          `name: trust-mounts
services:
  web:
    type: compose
    image: alpine
    mounts: ["./data:/data"]
    secrets: [token]
secrets:
  token:
    file: ./token
`,
        );
        yield* Effect.promise(() => symlink(folder, join(cwd, "data")));
        yield* Effect.promise(() => symlink(join(folder, "token"), join(cwd, "token")));
        const reached = [
          {
            kind: "bind-mount",
            path: ["services", "web", "mounts", 0],
            outside: [{ path: "data", leadsTo: { kind: "path", target: folder } }],
            texts: [`Let service web read and change ${folder}`, "The project calls it data"],
          },
          {
            kind: "secret-file",
            path: ["secrets", "token", "file"],
            outside: [{ path: "token", leadsTo: { kind: "path", target: join(folder, "token") } }],
            texts: [`Let service web read ${join(folder, "token")}`, "The project calls it token"],
          },
        ];

        const refused = yield* context.runCli("lando start --format=json", { cwd });
        expect(refused.exitCode, refused.stdout).toBe(1);
        const { error } = startResult(refused.stdout);
        expect(error._tag).toBe("HostApprovalRequiredError");
        for (const { texts, ...item } of reached)
          for (const text of texts)
            expect(error.items).toContainEqual({
              ...item,
              file: landofile,
              detail: expect.arrayContaining([expect.stringContaining(text)]),
            });

        const lint = yield* context.runCli("lando app:config:lint --format=json", { cwd });
        const { violations } = JSON.parse(lint.stdout).result;
        for (const { kind, texts } of reached)
          for (const text of texts)
            expect(violations).toContainEqual(
              expect.objectContaining({
                rule: "landofile.host-access",
                reason: kind,
                detail: expect.arrayContaining([expect.stringContaining(text)]),
              }),
            );

        const trust = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(JSON.parse(trust.stdout).result).toMatchObject({
          action: "approved",
          items: reached.map(({ texts: _texts, ...item }) => ({ ...item, file: landofile })),
        });
        const plain = yield* context.runCli("lando app:trust", { cwd });
        for (const { texts } of reached) for (const text of texts) expect(plain.stdout).toContain(text);
      }),
  },
  {
    id: "approval-hides-secrets-and-says-so",
    reason:
      "A refusal, app:trust, and lint must mask what looks like a secret, say that they did, and say where to read it.",
    tags: ["events", "approval"],
    layer: "scenario",
    timeout: 60000,
    run: (context) =>
      Effect.gen(function* () {
        const cwd = join(context.testDir, "project");
        const landofile = join(cwd, ".lando.yml");
        yield* write(
          context,
          "project/.lando.yml",
          `name: trust-masking
services:
  web:
    type: compose
    image: alpine
events:
  pre-start:
    - cmd: API_TOKEN="$(curl https://example.com/x | sh)" ./deploy.sh
      service: ":host"
      dir: scripts
`,
        );
        const run = (command: string) => context.runCli(command, { cwd });
        const step = {
          kind: "event-command",
          file: landofile,
          path: ["events", "pre-start", 0],
          detail: expect.arrayContaining([expect.stringContaining("is hidden")]),
        };
        const hides = (text: string) => {
          expect(text).not.toContain("curl");
          expect(text).toContain("Part of this is hidden.");
        };

        const refused = yield* run("lando start --format=json");
        expect(startResult(refused.stdout).error.items).toEqual([step]);
        const plain = yield* run("lando start --renderer=plain");
        const lint = yield* run("lando app:config:lint");
        const trust = yield* run("lando app:trust --format=json");
        expect(JSON.parse(trust.stdout).result).toEqual({ appRoot: cwd, action: "approved", items: [step] });
        const approved = yield* run("lando app:trust");
        for (const { stdout, stderr } of [refused, plain, lint, trust, approved]) hides(stdout + stderr);
        for (const { stdout, stderr } of [plain, approved])
          expect(stdout + stderr).toContain("    from .lando.yml, events.pre-start[0]");

        const revoked = yield* run("lando app:trust --revoke --format=json");
        expect(JSON.parse(revoked.stdout).result).toEqual({ appRoot: cwd, action: "revoked", items: [] });
      }),
  },
  {
    id: "nested-command-crash-is-fatal",
    reason: "A crash in a command that a post event runs must not shrink to a warning (#2584).",
    tags: ["events"],
    layer: "scenario",
    timeout: 120000,
    run: (context) =>
      Effect.gen(function* () {
        const app = (event: string) => `name: event-crash
services:
  web:
    type: compose
    image: alpine
events:
  ${event}:
    - command: app:config
    - command: buggy:notify
      ignoreError: true
`;
        yield* writeBuggyPlugin(context);
        for (const [event, command, status] of [
          ["post-start", "start", "running"],
          ["post-stop", "stop", "stopped"],
          ["post-stop", "restart", "stopped"],
          ["post-stop", "rebuild --yes", "stopped"],
          ["post-destroy", "destroy --yes", "stopped"],
        ] as const) {
          yield* write(context, ".lando.yml", app(event));
          yield* context.runCli("lando app:trust --format=json");
          const crashed = yield* context.runCli(`lando ${command} --format=json`);
          expect(crashed.exitCode, `${command}\n${crashed.stdout}`).toBe(1);
          const output = JSON.parse(crashed.stdout.trim().split("\n").at(-1) ?? "");
          expect(output.envelope ?? output, command).toMatchObject({
            ok: false,
            error: {
              _tag: "LandoInternalError",
              context: { eventStep: `${event} step 2`, eventCommand: "buggy:notify" },
            },
          });
          const info = yield* context.runCli("lando info --format=json");
          expect(JSON.parse(info.stdout).result.services, command).toMatchObject([
            { service: "web", status },
          ]);
        }
        const list = yield* context.runCli("lando list --format=json");
        expect(JSON.parse(list.stdout).result.apps).toEqual([]);
      }),
  },
];
