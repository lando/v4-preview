import { expect } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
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

export const cases: readonly GuideCase[] = [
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
            path: ["events", "post-start", 0],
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
            await Bun.write(target, "select 1;\n");
            await mkdir(join(link, ".."), { recursive: true });
            await rm(link, { force: true });
            await symlink(target, link);
          });
        const app = (file: string) =>
          `name: linked-dump\nservices:\n  db:\n    type: postgres\nevents:\n${event("command: db:import")}      args:\n        file: ${file}\n`;
        const step = { kind: "event-command", path: ["events", "post-start", 0] };
        const start = Effect.map(context.runCli("lando start --format=json", { cwd }), ({ stdout }) => {
          const { error } = startResult(stdout);
          return error?._tag === "HostApprovalRequiredError" ? error.items : [];
        });
        yield* context.runCli("lando app:trust --revoke --format=json", { cwd });
        yield* write(context, "project/.lando.yml", app("dumps/shop.sql"));
        for (const name of ["one.sql", "two.sql"]) {
          yield* pointAt(name);
          const detail = expect.stringMatching(
            new RegExp(`^dumps/shop\\.sql leads to .*${name}, outside`, "u"),
          );
          const lint = yield* context.runCli("lando app:config:lint --format=json", { cwd });
          expect(JSON.parse(lint.stdout).result.violations, name).toContainEqual(
            expect.objectContaining({
              rule: "landofile.host-access",
              path: step.path,
              message: expect.stringContaining(name),
            }),
          );
          expect(yield* start, name).toEqual([expect.objectContaining({ ...step, detail })]);
          const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
          expect(trusted.exitCode, trusted.stdout).toBe(0);
          expect(yield* start, name).toEqual([]);
        }
        yield* write(context, "project/dumps/inside.sql", "select 1;\n");
        yield* write(context, "project/.lando.yml", app("dumps/inside.sql"));
        expect(yield* start).toEqual([]);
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
        yield* write(context, "project/dumps/shop.sql", "select 1;\n");
        yield* write(context, "secret.txt", "secret\n");
        const start = (flags = "") =>
          Effect.map(context.runCli(`lando start${flags} --format=json`, { cwd }), ({ stdout }) =>
            startResult(stdout),
          );
        const refusal = expect.objectContaining({
          code: "LANDO_EVENT_STEP_FAILED",
          message: expect.stringMatching(/did not run: dumps\/shop\.sql leads to .*secret\.txt, outside/u),
          remediation: expect.stringContaining("name the outside file directly"),
        });

        const trusted = yield* context.runCli("lando app:trust --format=json", { cwd });
        expect(trusted.exitCode, trusted.stdout).toBe(0);
        expect((yield* start()).warnings).not.toContainEqual(refusal);

        yield* Effect.promise(async () => {
          await rm(dump);
          await symlink(join(context.testDir, "secret.txt"), dump);
        });
        expect((yield* start()).warnings).toContainEqual(refusal);
        yield* context.runCli("lando app:trust --format=json", { cwd });
        expect((yield* start()).warnings).toContainEqual(refusal);
        expect((yield* start(" --trust-project")).warnings).toContainEqual(refusal);
      }),
  },
];
