import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sitesUnder } from "@lando/landofile/compiled-sites";
import { AppPlan, type ToolingTaskShape } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { YAML } from "bun";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import { invocationAuthorityForPlan } from "../../src/planner/invocation-authority.ts";
import * as Registry from "../../src/plugins/registry.ts";
import * as Planner from "../../src/services/planner.ts";
import { compileEventStepProgram } from "../../src/tooling/step-compiler.ts";
import { resolveToolingTaskShape, runToolingStepProgram } from "../../src/tooling/step-runner.ts";
import { besidesSecretApprovals } from "../approved-secrets.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const SECRET = "{{ services.database.creds.password }}";
const ENCODED = "{{ url.encodeComponent(services.database.creds.password) }}";
const CONNECTION_URL = "{{ services.database.connectionUrl }}";

/** The command echoes one generated variable, and that variable is the unresolved reference. */
const expectBoundEcho = (command: unknown, env: unknown) => {
  const [name = "<none>", ...others] = Object.keys(env ?? {});
  expect(others).toEqual([]);
  expect(env).toEqual({ [name]: { _tag: "SecretRef", reference: "DB" } });
  expect(command).toBe(`echo "$${name}"""`);
};

const database = { database: { type: "mariadb:11.4", creds: { password: "${secret:DB}" } } };
const appWith = (rest: Readonly<Record<string, unknown>>) => ({
  name: "secret-commands",
  services: database,
  ...rest,
});

/** Plans the app, then reads the plan back from JSON as a later command does. */
const planned = (rest: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const compiled = yield* compileTestLandofile(appWith(rest));
    const plan = yield* planWithCapabilities(compiled, TestRuntimeProvider.capabilities);
    return Schema.decodeUnknownSync(AppPlan)(JSON.parse(JSON.stringify(Schema.encodeSync(AppPlan)(plan))));
  }).pipe(
    Effect.provide(Planner.layer.pipe(Layer.provide(pathsServiceLayer()))),
    Effect.provide(Registry.layerWith({ user: false, app: false })),
  );

const resolveTask = Effect.fnUntraced(function* (plan: AppPlan, name: string) {
  const task = effectiveToolingForPlan(plan)?.[name];
  if (task === undefined) return yield* Effect.die(new Error(`Missing task ${name}`));
  return yield* resolveToolingTaskShape(
    task,
    {},
    sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], ["tooling", name]),
  );
});

const lint = async (rest: Readonly<Record<string, unknown>>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-secret-command-"));
  try {
    await Bun.write(join(root, ".lando.yml"), YAML.stringify(appWith(rest), null, 2));
    return await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(
        Effect.map(besidesSecretApprovals),
        Effect.provide(Registry.layerWith({ user: false, app: false })),
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const taskForms: ReadonlyArray<{
  readonly form: string;
  readonly task: unknown;
  readonly site: string;
  readonly text: (task: ToolingTaskShape) => unknown;
}> = [
  { form: "cmd", task: { cmd: `echo ${SECRET}` }, site: "cmd", text: ({ cmd }) => cmd },
  { form: "shorthand", task: `echo ${SECRET}`, site: "cmd", text: ({ cmd }) => cmd },
  { form: "cmds step", task: { cmds: [`echo ${SECRET}`] }, site: "cmds.0", text: ({ cmds }) => cmds?.[0] },
];

test.each([...taskForms])(
  "a $form that reads a secret-backed password binds it when the task runs",
  async ({ task, site, text }) => {
    const plan = await Effect.runPromise(planned({ tooling: { probe: task } }));
    const resolved = await Effect.runPromise(resolveTask(plan, "probe"));
    expectBoundEcho(text(resolved.task), resolved.bindings.commands.get(site));
    expect(await lint({ tooling: { probe: task } })).toMatchObject({ valid: true, violations: [] });
  },
);

test("a var command that reads a secret-backed password binds it when the task runs", async () => {
  const task = { cmd: "echo {{ vars.V }}", vars: { V: { sh: `echo ${SECRET}` } } };
  const plan = await Effect.runPromise(planned({ tooling: { probe: task } }));
  const ran: { readonly command: unknown; readonly env: unknown }[] = [];
  const shape = effectiveToolingForPlan(plan)?.probe;
  if (shape === undefined) throw new Error("Missing task probe");
  await Effect.runPromise(
    resolveToolingTaskShape(
      shape,
      {},
      sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], ["tooling", "probe"]),
      {
        name: "probe",
        evaluate: ({ command, bindings }) =>
          Effect.sync(() => {
            ran.push({ command, env: bindings });
            return "value";
          }),
      },
    ),
  );
  expect(ran).toHaveLength(1);
  expectBoundEcho(ran[0]?.command, ran[0]?.env);
});

test.each([
  { form: "bare string", step: `echo ${SECRET}` },
  { form: "cmd", step: { cmd: `echo ${SECRET}` } },
  { form: "defer", step: { defer: `echo ${SECRET}` } },
])("an event $form that reads a secret-backed password binds it when the step runs", async ({ step }) => {
  const plan = await Effect.runPromise(planned({ events: { "post-start": [step] } }));
  const [entry] = plan.events?.["post-start"] ?? [];
  if (entry === undefined) throw new Error("Missing event step");
  const ran: { readonly command: unknown; readonly env: unknown }[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const program = yield* compileEventStepProgram([entry.step], undefined, [
        {
          authoredIndex: 0,
          source: entry.source,
          invocationSites: sitesUnder(invocationAuthorityForPlan(plan)?.sites ?? [], [
            "events",
            "post-start",
            0,
          ]),
        },
      ]);
      yield* runToolingStepProgram(
        program,
        {},
        {
          runCmd: (leaf) => Effect.sync(() => ran.push({ command: leaf.command, env: leaf.env })),
          runCommand: () => Effect.void,
          runTask: () => Effect.void,
          present: () => Effect.void,
        },
      );
    }),
  );
  expect(ran).toHaveLength(1);
  expectBoundEcho(ran[0]?.command, ran[0]?.env);
  expect(await lint({ events: { "post-start": [step] } })).toMatchObject({ valid: true, violations: [] });
});

const HOLD = "This expression reads a secret, and";

test.each([
  {
    field: "an argv cmd",
    rest: { tooling: { probe: { cmd: ["echo", SECRET] } } },
    path: ["tooling", "probe", "cmd", 1],
    message: `${HOLD} tooling.probe.cmd[1] can't hold one.`,
    remediation: `Set tooling.probe.env.DB to ${SECRET} and read DB from the environment in your program, or use a string cmd that reads $DB. Array commands run without a shell.`,
  },
  {
    field: "a task description",
    rest: { tooling: { probe: { cmd: "true", description: `uses ${SECRET}` } } },
    path: ["tooling", "probe", "description"],
    message: `${HOLD} tooling.probe.description can't hold one.`,
    remediation: expect.stringContaining(
      "or an expression that reads one, only in a service environment value",
    ),
  },
  {
    field: "an event step dir",
    rest: { events: { "post-start": [{ cmd: "true", dir: SECRET }] } },
    path: ["events", "post-start", 0, "dir"],
    message: `${HOLD} events.post-start[0].dir can't hold one.`,
    remediation: expect.any(String),
  },
  {
    field: "a service command",
    rest: { services: { ...database, web: { type: "node:22", command: `serve ${SECRET}` } } },
    path: ["services", "web", "command"],
    message: `${HOLD} services.web.command can't hold one.`,
    remediation: expect.stringContaining(`Set services.web.environment.DB to ${SECRET}.`),
  },
])("$field that reads a secret-backed password says where the secret may go", async (entry) => {
  const failure = await Effect.runPromise(Effect.flip(planned(entry.rest)));
  expect(failure).toMatchObject({
    _tag: "ConfigExpressionError",
    path: entry.path,
    message: entry.message,
    remediation: entry.remediation,
  });
  expect((await lint(entry.rest)).violations).toEqual([
    expect.objectContaining({ path: entry.path, message: entry.message, suggestion: entry.remediation }),
  ]);
});

const DERIVED = "a command can take only the secret itself";

test.each([
  {
    site: "a tooling cmd",
    rest: { tooling: { probe: `echo ${ENCODED}`, other: "true" } },
    path: ["tooling", "probe", "cmd"],
    source: ["tooling", "probe"],
    suggestion: `Use the object form: set tooling.probe.cmd to this command with $DB in place of the expression, and tooling.probe.env.DB to ${ENCODED}. The shell reads it when the task runs.`,
  },
  {
    site: "a cmds step",
    rest: { tooling: { probe: { cmds: ["true", { cmd: `echo ${ENCODED}` }] } } },
    path: ["tooling", "probe", "cmds", 1, "cmd"],
    suggestion: `Set tooling.probe.cmds[1].env.DB to ${ENCODED} and write $DB in the command. The shell reads it when the step runs.`,
  },
  {
    site: "a var command",
    rest: { tooling: { probe: { cmd: "echo {{ vars.V }}", vars: { V: { sh: `echo ${ENCODED}` } } } } },
    path: ["tooling", "probe", "vars", "V", "sh"],
    suggestion: expect.stringContaining(`Set tooling.probe.vars.V.env.DB to ${ENCODED}`),
  },
  {
    site: "a cmd that reads the connection URL",
    rest: { tooling: { probe: { cmd: `echo ${CONNECTION_URL}` } } },
    path: ["tooling", "probe", "cmd"],
    suggestion: `Set tooling.probe.env.DB to ${CONNECTION_URL} and write $DB in the command. The shell reads it when the task runs.`,
  },
  {
    site: "an event step",
    rest: { events: { "post-start": [{ cmd: `echo ${ENCODED}` }] } },
    path: ["events", "post-start", 0, "cmd"],
    suggestion: `Set events.post-start[0].env.DB to ${ENCODED} and write $DB in the step's cmd.`,
  },
])("lint reports text built around a secret in $site, and the app still plans", async (entry) => {
  const { valid, violations } = await lint(entry.rest);
  expect(valid).toBe(false);
  expect(violations).toHaveLength(1);
  expect(violations[0]).toMatchObject({
    path: entry.path,
    severity: "error",
    message: expect.stringContaining(DERIVED),
    suggestion: entry.suggestion,
    source: { layer: "canonical", path: entry.source ?? entry.path },
  });
  await Effect.runPromise(planned(entry.rest));
});

test("lint skips text built around a secret in an event step that never runs", async () => {
  const step = { cmd: `echo ${ENCODED}` };
  const { violations } = await lint({
    tooling: { off: { cmd: "true", disabled: true } },
    events: {
      "post-start": [{ ...step, if: false }, { ...step, for: [] }, step],
      "pre-off": [step],
    },
  });
  expect(violations.map(({ path }) => path)).toEqual([["events", "post-start", 2, "cmd"]]);
});

test("a task that builds text around a secret fails with the wording lint reports", async () => {
  const rest = { tooling: { probe: { cmd: `echo ${ENCODED}` }, other: { cmd: "echo fine" } } };
  const plan = await Effect.runPromise(planned(rest));
  const failure = await Effect.runPromise(Effect.flip(resolveTask(plan, "probe")));
  const [violation] = (await lint(rest)).violations;
  expect(failure).toMatchObject({
    _tag: "ToolingCompileError",
    message: violation?.message,
    remediation: violation?.suggestion,
  });
  expect((await Effect.runPromise(resolveTask(plan, "other"))).task.cmd).toBe("echo fine");
});

test("lint reports a secret-backed password where the shell can't read it", async () => {
  const { violations } = await lint({ tooling: { probe: { cmd: `echo \`echo ${SECRET}\`` } } });
  expect(violations).toEqual([
    expect.objectContaining({
      path: ["tooling", "probe", "cmd"],
      message: expect.stringContaining("a backtick"),
      suggestion: `Set tooling.probe.env.DB to ${SECRET} and write $DB in the command. The shell reads it when the task runs.`,
    }),
  ]);
});

test("lint reports a missing value beside a secret reference instead of failing", async () => {
  const { valid, violations } = await lint({
    tooling: { probe: { cmd: "echo ${secret:TOKEN} {{ env.LANDO_TEST_ABSENT }}" } },
  });
  expect(valid).toBe(false);
  expect(violations).toEqual([
    expect.objectContaining({
      path: ["tooling", "probe", "cmd"],
      message: expect.stringContaining("env.LANDO_TEST_ABSENT"),
    }),
  ]);
});
