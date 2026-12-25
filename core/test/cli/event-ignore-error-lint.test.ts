import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { runAppEvent } from "@lando/engine/operations/events";
import * as Registry from "@lando/engine/plugins/registry";
import { ProjectApprovals } from "@lando/engine/project-approval/authorize";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as Planner from "@lando/engine/services/planner";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import {
  PathsService,
  Renderer,
  RuntimeProviderRegistry,
  ShellRunner,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry, planWithCapabilities } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { YAML } from "bun";
import { Context, Effect, Layer, Result } from "effect";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { approvedScriptFixtureLayer } from "../_support/project-approval.ts";
import { environmentResolverLayer } from "../_support/value-contracts.ts";

/** An expression in the step's input, which Lando can read only when the step runs. */
const LATE = { for: ["x"], raw: ["{{ item }}"] };

/**
 * Every reason lint gives for a step's target, with what `ignoreError: true` does to that failure in
 * a real event run. `says` is part of the run's own error, so a row can't pass on another failure.
 */
const rows = [
  {
    reason: "unknown-service",
    step: { cmd: "echo x", service: "wbe" },
    says: "no such service",
    hidden: true,
  },
  { reason: "unknown-task", step: { task: "nosuch" }, says: "nosuch", hidden: true },
  { reason: "disabled-task", step: { task: "off" }, says: "disabled", hidden: true },
  { reason: "disabled-task", step: { task: "app:parked" }, says: "disabled", hidden: true },
  { reason: "disabled-task", step: { command: "app:off" }, says: "disabled", hidden: true },
  { reason: "disabled-task", step: { command: "app:parked" }, says: "disabled", hidden: true },
  {
    reason: "disabled-task",
    step: { command: "app:off", flags: { level: "short" } },
    says: "disabled",
    hidden: true,
  },
  {
    reason: "disabled-task",
    step: { command: "app:gone", flags: { level: "short" } },
    says: "disabled",
    hidden: true,
  },
  { reason: "unknown-command", step: { command: "app:nosuch" }, says: "Unknown canonical", hidden: false },
  {
    reason: "unknown-command",
    step: { command: "app:nosuch", ...LATE },
    says: "Unknown canonical",
    hidden: true,
  },
  {
    reason: "refused-command",
    step: { command: "db:creds:apply" },
    says: "Database credential",
    hidden: false,
  },
  {
    reason: "refused-command",
    step: { command: "db:creds:apply", ...LATE },
    says: "Database credential",
    hidden: true,
  },
  { reason: "refused-command", step: { command: "app:start" }, says: "reentered", hidden: false },
  { reason: "refused-command", step: { command: "app:start", ...LATE }, says: "reentered", hidden: false },
  {
    reason: "unknown-input",
    step: { command: "app:cache:refresh", flags: { nope: true } },
    says: "Unknown flag nope",
    hidden: false,
  },
  {
    reason: "unknown-input",
    step: { command: "app:cache:refresh", flags: { nope: true }, ...LATE },
    says: "Unknown flag nope",
    hidden: true,
  },
  {
    reason: "missing-input",
    step: { command: "meta:recipes:describe" },
    says: "Missing required argument ref",
    hidden: false,
  },
  {
    reason: "input-type",
    step: { command: "apps:list", flags: { status: "active" } },
    says: "must be an array",
    hidden: false,
  },
  {
    reason: "input-option",
    step: { command: "apps:list", flags: { status: ["actve"] } },
    says: "status takes one of",
    hidden: false,
  },
  {
    reason: "raw-input",
    step: { command: "apps:list", raw: ["extra"] },
    says: "does not accept raw arguments",
    hidden: false,
  },
  {
    reason: "unknown-input",
    step: { command: "app:good", flags: { nope: true } },
    says: "Unknown flag nope",
    hidden: true,
  },
  {
    reason: "unknown-input",
    step: { command: "app:good", args: { nope: "x" } },
    says: "Unknown argument nope",
    hidden: true,
  },
  {
    reason: "missing-input",
    step: { command: "app:deploy", flags: { env: "prod" } },
    at: "args.target",
    says: "Provide target.",
    hidden: true,
  },
  {
    reason: "input-type",
    step: { command: "app:deploy", args: { target: "a" }, flags: { env: 3 } },
    at: "flags.env",
    says: "Pass a string for env.",
    hidden: true,
  },
  {
    reason: "input-option",
    step: { command: "app:deploy", args: { target: "a" }, flags: { env: "prd" } },
    at: "flags.env",
    says: "env takes one of: dev, prod.",
    hidden: true,
  },
  {
    reason: "raw-input",
    step: { command: "app:deploy", raw: ["extra"] },
    at: "raw",
    says: "raw argument tail",
    hidden: true,
  },
  {
    reason: "unknown-input",
    step: { command: "app:deploy", flags: { target: "x" } },
    at: "flags.target",
    says: "Remove target, or use one of: env, force.",
    hidden: true,
  },
  {
    reason: "unknown-input",
    step: { command: "app:deploy", args: { env: "dev" } },
    at: "args.env",
    says: "Remove env, or use one of: target.",
    hidden: true,
  },
  {
    reason: "unknown-input",
    step: { command: "app:good", flags: { yes: true } },
    at: "flags.yes",
    says: "Remove yes. lando good takes no flags.",
    hidden: true,
  },
  {
    reason: "input-type",
    step: { command: "app:deploy", args: { target: "a" }, flags: { force: "yes" } },
    at: "flags.force",
    says: "Pass true or false for force.",
    hidden: true,
  },
  {
    reason: "input-type",
    step: { command: "app:wipe", flags: { yes: "yes" } },
    at: "flags.yes",
    says: "Pass true or false for yes.",
    hidden: true,
  },
  {
    reason: "input-type",
    step: { command: "app:destroy", flags: { yes: "yes" } },
    at: "flags.yes",
    says: "Pass true or false for yes.",
    hidden: false,
  },
  {
    reason: "missing-input",
    step: { command: "app:pick" },
    at: "flags.svc",
    says: "Pass the name of a service in this app for svc.",
    hidden: true,
  },
  {
    reason: "missing-input",
    step: { command: "app:pickvar" },
    at: "flags.svc",
    says: "Pass the name of a service in this app for svc.",
    hidden: true,
  },
  { reason: "needs-yes", step: { task: "wipe" }, says: "does not approve", hidden: false },
  { reason: "needs-yes", step: { task: "clean" }, says: "does not approve", hidden: false },
  { reason: "needs-yes", step: { command: "app:wipe" }, says: "does not approve", hidden: false },
  { reason: "needs-yes", step: { command: "app:wipe", ...LATE }, says: "does not approve", hidden: false },
  { reason: "needs-yes", step: { command: "app:clean" }, says: "does not approve", hidden: false },
  { reason: "needs-yes", step: { command: "app:destroy" }, says: "does not approve", hidden: false },
] as const;

const script = (key: string) => `# ---\n# summary: Script\n# ${key}: true\n# ---\ntrue\n`;

const withApp = async <A>(step: object, use: (root: string, landofile: object) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-ignore-error-")));
  try {
    const task = { service: "web", cmd: "true" };
    const landofile = {
      name: "ignore-error",
      services: { web: { type: "compose", image: "alpine:3" } },
      tooling: {
        off: { ...task, disabled: true },
        gone: false,
        wipe: { ...task, destructive: true },
        good: task,
        pick: { service: ":svc", cmd: "true", flags: { svc: {} } },
        pickvar: { ...task, flags: { svc: {} }, vars: { v: { sh: "true", service: ":svc" } } },
        deploy: {
          ...task,
          flags: { env: { choices: ["dev", "prod"] }, force: { boolean: true } },
          args: { target: { required: true } },
        },
      },
      events: { "pre-start": [step] },
    };
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await writeFile(join(root, ".lando/scripts/parked.bun.sh"), script("disabled"));
    await writeFile(join(root, ".lando/scripts/clean.bun.sh"), script("destructive"));
    await writeFile(join(root, ".lando.yml"), YAML.stringify(landofile, null, 2));
    return await use(root, landofile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const registry = Registry.layerWith({ user: false, app: false });

const lint = (root: string) =>
  Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(registry))).then(({ violations }) =>
    violations.filter(
      ({ rule, reason }) => rule === "landofile.event" && reason !== "container-step-unavailable",
    ),
  );

/** Plans the Landofile as written and runs its `pre-start`, with every approval given. */
const run = async (root: string, landofile: object) => {
  const file = join(root, ".lando.yml");
  const plan = await Effect.runPromise(
    loadAuthoredDocuments([{ file, value: landofile }], { appRoot: root, file }).pipe(
      Effect.flatMap((loaded) => planWithCapabilities(loaded, TestRuntimeProvider.capabilities)),
      Effect.provide(
        Planner.layer.pipe(
          Layer.provide(Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: join(root, "data") }))),
        ),
      ),
      Effect.provide(registry),
    ),
  );
  const redaction = makeRedactionService();
  const quiet = () => Effect.void;
  const runtime = Layer.mergeAll(
    BunProcessRunner.layer,
    LandoEventService.layer,
    approvedScriptFixtureLayer(root),
    environmentResolverLayer({}, redaction),
    Layer.succeed(RedactionService, redaction),
    Layer.succeed(PrivateFileAccessService, ownerOnlyFileAccess),
    Layer.succeed(
      Renderer,
      Renderer.of({
        id: "silent",
        capabilities: RENDERER_CAPABILITIES_NONE,
        message: { info: quiet, warn: quiet, error: quiet },
        output: { stdout: quiet, stderr: quiet, document: quiet },
      }),
    ),
    Layer.succeed(
      ShellRunner,
      ShellRunner.of({
        exec: () => Effect.die("Unexpected shell execution"),
        run: () => Effect.die("Unexpected shell execution"),
        interactive: () => Effect.die("Unexpected interactive shell"),
        runScript: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      }),
    ),
    Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "succeeds",
        run: ({ tool, service }) =>
          Effect.succeed({ tool, service: String(service), exitCode: 0, stdout: "", stderr: "" }),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(TestRuntimeProvider) }),
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const context = Context.merge(
        Context.make(Context.Service<unknown>("ignore-error-lint"), {}),
        yield* Effect.context<Layer.Success<typeof runtime>>(),
      );
      return yield* runAppEvent(plan, "pre-start", {
        app: { kind: "user", id: plan.id, root: plan.root },
      }).pipe(
        Effect.provideService(EventCommandExecutor, makeEventCommandExecutor(context, builtInCommandEntries)),
      );
    }).pipe(Effect.provideService(ProjectApprovals, quiet), Effect.provide(runtime), Effect.result),
  );
};

test.each(rows.map((row) => ({ ...row, label: JSON.stringify(row.step) })))(
  "lint and the run agree about ignoreError on $label",
  async ({ reason, step, says, hidden, ...row }) => {
    await withApp(step, async (root, landofile) => {
      const result = await run(root, landofile);
      expect(JSON.stringify(Result.isFailure(result) ? result.failure : result)).toContain(says);
      const findings = await lint(root);
      expect(findings).toMatchObject([{ reason, severity: "error" }]);
      if (!("at" in row)) return;
      expect(findings[0]?.path.slice(3).join(".")).toBe(row.at);
      // Lint and the run give the same advice, once.
      const failure = Result.isFailure(result) ? result.failure : undefined;
      expect(failure).toMatchObject({ remediation: findings[0]?.suggestion });
      expect(`${findings[0]?.message} ${findings[0]?.suggestion}`).toContain(says);
    });
    await withApp({ ...step, ignoreError: true }, async (root, landofile) => {
      const [finding, ...others] = await lint(root);
      expect(others).toEqual([]);
      expect({
        runs: Result.isSuccess(await run(root, landofile)),
        reason: finding?.reason,
        severity: finding?.severity,
        saysHidden: finding?.message.includes("`ignoreError: true` hides the failure."),
      }).toEqual({ runs: hidden, reason, severity: hidden ? "warning" : "error", saysHidden: hidden });
    });
  },
);

test("a command Lando can check only when its step runs is never refused in a step that never runs", async () => {
  for (const [step, runs] of [
    [{ command: "app:nosuch", ...LATE, if: false }, true],
    [{ command: "app:nosuch", if: false }, false],
    [{ command: "apps:list", flags: { nope: true }, ...LATE, if: false }, true],
    [{ command: "apps:list", flags: { nope: true }, if: false }, false],
  ] as const)
    await withApp(step, async (root, landofile) => {
      expect(Result.isSuccess(await run(root, landofile))).toBe(runs);
      expect((await lint(root)).map(({ severity }) => severity)).toEqual(runs ? [] : ["error"]);
    });
});
