import { expect, test } from "bun:test";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { stopAppAtRoot } from "../../src/operations/stop.ts";
import { ProjectApprovals, makeProjectApprovals } from "../../src/project-approval/authorize.ts";
import { commandWarningFromEvent } from "../../src/services/command-warnings.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "../workspaces/local-adapters-fixture.ts";
import { beginUnfinishedStart } from "../workspaces/unfinished-start.ts";

const marker = "events.log";
const step = (cmd: string) => `    - service: ":host"\n      cmd: ${cmd}\n`;
const events = ["pre-init", "post-init", "pre-stop", "post-stop"]
  .map((name) => `  ${name}:\n${step(`echo ${name} >> ${marker}`)}`)
  .join("");

type RunningApp = LocalFixture & {
  readonly folder: string;
  readonly warnings: string[];
  readonly approvals: Effect.Success<ReturnType<typeof makeProjectApprovals>>;
};

const withRunningApp = (run: (fixture: RunningApp) => Promise<void>) => {
  const warnings: string[] = [];
  return withLocalFixture(
    {
      services: "  web:\n    type: nginx\n",
      routes: false,
      interactive: true,
      onEvent: (event) => {
        const warning = commandWarningFromEvent(event);
        if (warning !== undefined) warnings.push(warning.code);
      },
    },
    async (fixture) => {
      await appendFile(join(fixture.projectRoot, ".lando.yml"), `events:\n${events}`);
      fixture.git(fixture.projectRoot, "commit", "-qam", "Add events");
      fixture.interaction.answer = true;
      const approvals = await Effect.runPromise(fixture.provide(makeProjectApprovals()));
      const { receipt } = await Effect.runPromise(
        fixture.provide(
          Effect.gen(function* () {
            const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
            return yield* local.create({
              name: fixture.workspaceName,
              cpus: 0.125,
              memoryBytes: 256 * 1024 ** 2,
            });
          }).pipe(Effect.provideService(ProjectApprovals, approvals)),
        ),
      );
      const folder = receipt.workspace?.directory;
      if (folder === undefined) throw new Error("The workspace has no folder.");
      await rm(join(folder, marker), { force: true });
      warnings.length = 0;
      fixture.interaction.confirmCalls.length = 0;
      await run({ ...fixture, folder, warnings, approvals });
    },
  );
};

const stop = ({ approvals, folder, provide, workspaceName }: RunningApp) =>
  provide(
    stopAppAtRoot(folder, {}, { workspaceName, authoredSteps: false }).pipe(
      Effect.provideService(ProjectApprovals, approvals),
    ),
  );

test.each(["its events approved", "a broken Landofile"] as const)(
  "stops a workspace app with %s, and neither reads the Landofile nor runs an event",
  (scenario) =>
    withRunningApp(async (fixture) => {
      if (scenario === "a broken Landofile") await writeFile(join(fixture.folder, ".lando.yml"), "events: [");

      const result = await Effect.runPromise(stop(fixture));

      expect(result).toMatchObject({ outcome: "stopped", servicesStopped: ["web"] });
      expect(await Bun.file(join(fixture.folder, marker)).exists()).toBe(false);
      expect(fixture.warnings).toEqual([]);
      expect(fixture.interaction.confirmCalls).toEqual([]);
    }),
);

test("an unfinished start names the command that settles it, without reading the Landofile", () =>
  withRunningApp(async (fixture) => {
    const { folder } = fixture;
    await Effect.runPromise(beginUnfinishedStart(fixture, folder));
    await writeFile(join(folder, ".lando.yml"), "events: [");

    expect(await Effect.runPromise(Effect.flip(stop(fixture)))).toMatchObject({
      _tag: "FileSyncStopError",
      remediation: `Run \`lando destroy --keep-data\` in ${folder}, then run the same command again.`,
    });
    expect(fixture.warnings).toEqual([]);
  }));
