import { expect, onTestFinished, test } from "bun:test";
import type { GlobalConfig } from "@lando/sdk/schema";
import { Effect } from "effect";
import { runEventToolingCommand } from "../../src/operations/event-tooling-command.ts";
import { runAppEvent } from "../../src/operations/events.ts";
import { effectiveToolingForPlan } from "../../src/planner/effective-tooling.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { compiledEventFixture } from "./compiled-event-fixture.ts";

const STEPS = `tooling:
  check:
    cmd: echo check
events:
  pre-start:
    - cmd: echo step
    - task: check
    - command: app:check
`;

/** The agent variables each kind of event step puts in its container command, in step order. */
const forwarded = async (agentEnv: string, globalConfig: typeof GlobalConfig.Encoded = {}) => {
  const h = await compiledEventFixture(`${agentEnv}${STEPS}`, globalConfig);
  onTestFinished(h.close);
  const task = effectiveToolingForPlan(h.plan)?.check;
  if (task === undefined) throw new Error("missing check task");
  await Effect.runPromise(
    runAppEvent(h.plan, "pre-start").pipe(
      Effect.provideService(EventCommandExecutor, {
        run: ({ flags, args, argv }) =>
          runEventToolingCommand({
            plan: h.plan,
            name: "check",
            task,
            input: { _tag: "NamedMaps", flags, args, passthroughArgv: argv },
          }).pipe(Effect.provide(h.runtime)),
      }),
      Effect.provide(h.runtime),
      Effect.provideService(HostExecutionDefaults, {
        cwd: h.plan.root,
        platform: "linux",
        env: { CLAUDECODE: "1", CI: "true", TEAM_AGENT: "yes" },
      }),
    ),
  );
  return h.specs.map(({ env }) =>
    ["CLAUDECODE", "CI", "TEAM_AGENT"].filter((name) => env !== undefined && Object.hasOwn(env, name)),
  );
};

test.each<{
  readonly name: string;
  readonly app: string;
  readonly global: (typeof GlobalConfig.Encoded)["agentEnv"];
  readonly names: string[];
}>([
  { name: "nothing set", app: "", global: {}, names: ["CLAUDECODE", "CI"] },
  { name: "the app opts out", app: "agentEnv:\n  enabled: false\n", global: {}, names: [] },
  { name: "the app denies one name", app: "agentEnv:\n  deny: [CI]\n", global: {}, names: ["CLAUDECODE"] },
  { name: "global config opts out", app: "", global: { enabled: false }, names: [] },
  {
    name: "global config opts out and the app opts in",
    app: "agentEnv:\n  enabled: true\n",
    global: { enabled: false },
    names: [],
  },
  {
    name: "both sides deny",
    app: "agentEnv:\n  deny: [CI]\n",
    global: { allow: ["TEAM_AGENT"], deny: ["CLAUDECODE"] },
    names: ["TEAM_AGENT"],
  },
])("event steps forward the agent variables policy allows: $name", async ({ app, global, names }) => {
  expect(await forwarded(app, global === undefined ? {} : { agentEnv: global })).toEqual([
    names,
    names,
    names,
  ]);
});
