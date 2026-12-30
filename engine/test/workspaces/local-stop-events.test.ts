import { expect, test } from "bun:test";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { LandofileEventStepFailedError, ProxyError } from "@lando/sdk/errors";
import { Effect, Exit } from "effect";
import { ProjectApprovals, makeProjectApprovals } from "../../src/project-approval/authorize.ts";
import { commandWarningFromEvent } from "../../src/services/command-warnings.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

const services = "  web:\n    type: nginx\n";
const claim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };
const marker = "stop-events.log";
const hook = (label: string) => `    - service: ":host"\n      cmd: echo ${label} >> ${marker}\n`;
const events = (...labels: readonly string[]) =>
  `events:\n${labels.map((label) => `  ${label}:\n${hook(label)}`).join("")}`;

const runningWorkspace = (fixture: LocalFixture) =>
  Effect.gen(function* () {
    const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
    const approvals = yield* ProjectApprovals;
    const workspace = fixture.workspaceName;
    const { receipt } = yield* local.create({ name: workspace, ...claim });
    const folder = receipt.workspace?.directory;
    if (folder === undefined) throw new Error("Workspace checkout was not published.");
    return {
      folder,
      stop: local.stop({ workspace }).pipe(Effect.provideService(ProjectApprovals, approvals)),
      resumeStop: (requestId: string) =>
        local.stop({ requestId }).pipe(Effect.provideService(ProjectApprovals, approvals)),
    };
  }).pipe(Effect.provideServiceEffect(ProjectApprovals, makeProjectApprovals()));

test("resuming after route withdrawal fails can run approved stop hooks again", () => {
  const routerFailure = new ProxyError({
    proxyId: "test",
    message: "The router did not acknowledge withdrawal.",
    remediation: "Restore router access.",
  });
  let blocked = true;
  return withLocalFixture(
    {
      services,
      routes: false,
      interactive: true,
      beforeRemoveRoutes: Effect.suspend(() => (blocked ? Effect.fail(routerFailure) : Effect.void)),
    },
    async (fixture) => {
      await appendFile(join(fixture.projectRoot, ".lando.yml"), events("pre-stop", "post-stop"));
      fixture.git(fixture.projectRoot, "commit", "-qam", "Add stop events");
      fixture.interaction.answer = true;
      const { folder, stop, resumeStop } = await Effect.runPromise(
        fixture.provide(runningWorkspace(fixture)),
      );
      await rm(join(folder, marker), { force: true });
      const failure = await Effect.runPromiseExit(fixture.provide(stop));
      if (Exit.isSuccess(failure)) throw new Error("The first stop unexpectedly succeeded.");
      const { error, workspaceReceipt } = failureOutcomeFromCause(failure.cause);
      expect(error).toMatchObject({ _tag: "ProxyError", message: routerFailure.message });
      if (workspaceReceipt === undefined) throw new Error("The failed stop did not return a receipt.");
      expect(await readFile(join(folder, marker), "utf8")).toBe("pre-stop\npost-stop\n");

      blocked = false;
      const { receipt } = await Effect.runPromise(fixture.provide(resumeStop(workspaceReceipt.requestId)));

      expect(await readFile(join(folder, marker), "utf8")).toBe("pre-stop\npost-stop\npre-stop\npost-stop\n");
      expect(receipt).toMatchObject({ delivery: "settled", workspace: { state: "stopped" } });
      expect(receipt.workspace?.claim).toBeUndefined();
    },
  );
});

test("workspace stop reports an unreadable approval store without prompting or firing events", () => {
  const warnings: NonNullable<ReturnType<typeof commandWarningFromEvent>>[] = [];
  return withLocalFixture(
    {
      services,
      routes: false,
      interactive: true,
      onEvent: (event) => {
        const warning = commandWarningFromEvent(event);
        if (warning?.code === "LANDO_EVENTS_SKIPPED") warnings.push(warning);
      },
    },
    async (fixture) => {
      await appendFile(join(fixture.projectRoot, ".lando.yml"), events("pre-stop"));
      fixture.git(fixture.projectRoot, "commit", "-qam", "Add stop events");
      fixture.interaction.answer = true;
      const { folder, stop } = await Effect.runPromise(fixture.provide(runningWorkspace(fixture)));
      const store = join(fixture.paths.roots.userConfRoot, "host-approvals.json");
      await rm(store);
      await mkdir(store);
      fixture.interaction.confirmCalls.length = 0;

      const { receipt } = await Effect.runPromise(fixture.provide(stop));

      expect(receipt.workspace?.state).toBe("stopped");
      expect(await Bun.file(join(folder, marker)).exists()).toBe(false);
      expect(fixture.interaction.confirmCalls).toEqual([]);
      expect(warnings).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("saved approvals"),
          remediation: expect.not.stringContaining("workspace:start"),
        }),
      ]);
    },
  );
});

test("workspace stop skips all events if any stop event is unapproved, without prompting", async () => {
  const skips: string[] = [];
  await withLocalFixture(
    {
      services,
      routes: false,
      interactive: true,
      onEvent: (event) => {
        const warning = commandWarningFromEvent(event);
        if (warning?.code === "LANDO_EVENTS_SKIPPED") skips.push(warning.remediation ?? "");
      },
    },
    async (fixture) => {
      await appendFile(join(fixture.projectRoot, ".lando.yml"), events("pre-init"));
      fixture.git(fixture.projectRoot, "commit", "-qam", "Add the init event");
      fixture.interaction.answer = true;
      const { folder, stop } = await Effect.runPromise(fixture.provide(runningWorkspace(fixture)));
      await rm(join(folder, marker), { force: true });
      await writeFile(join(folder, ".lando.user.yml"), events("pre-stop"));
      fixture.interaction.confirmCalls.length = 0;

      const { receipt } = await Effect.runPromise(fixture.provide(stop));

      expect(receipt.workspace?.state).toBe("stopped");
      expect(receipt.workspace?.claim).toBeUndefined();
      expect(await Bun.file(join(folder, marker)).exists()).toBe(false);
      expect(fixture.interaction.confirmCalls).toEqual([]);
      expect(skips).toEqual([expect.stringContaining(`lando workspace:start ${fixture.workspaceName}`)]);
    },
  );
});

test.each(["approved", "approved but failing"] as const)(
  "workspace stop runs %s events with the ordinary stop diagnostics",
  (scenario) =>
    withLocalFixture({ services, routes: false, interactive: true }, async (fixture) => {
      const failing = scenario === "approved but failing";
      await appendFile(
        join(fixture.projectRoot, ".lando.yml"),
        failing
          ? 'events:\n  pre-stop:\n    - service: ":host"\n      cmd: cat missing-stop-input\n'
          : events("pre-init", "post-init", "pre-stop", "post-stop"),
      );
      fixture.git(fixture.projectRoot, "commit", "-qam", "Add stop events");
      fixture.interaction.answer = true;
      const { folder, stop } = await Effect.runPromise(fixture.provide(runningWorkspace(fixture)));
      await rm(join(folder, marker), { force: true });

      const result = await Effect.runPromiseExit(fixture.provide(stop));

      if (!failing) {
        if (Exit.isFailure(result)) throw new Error("Approved stop failed.", { cause: result.cause });
        expect(result.value.receipt.workspace?.state).toBe("stopped");
        expect(await readFile(join(folder, marker), "utf8")).toBe(
          "pre-init\npost-init\npre-stop\npost-stop\n",
        );
        return;
      }
      if (Exit.isSuccess(result)) throw new Error("Stop succeeded after a failing pre-stop step.");
      const { error, workspaceReceipt } = failureOutcomeFromCause(result.cause);
      expect(error).toMatchObject({
        _tag: "LandofileEventStepFailedError",
        event: "pre-stop",
        index: 0,
        exitCode: 1,
        message: expect.stringContaining("pre-stop step 1"),
        outputTail: expect.stringContaining("missing-stop-input"),
      });
      if (!(error instanceof LandofileEventStepFailedError)) throw error;
      expect(error.remediation).toContain("pre-stop step 1");
      expect(workspaceReceipt?.completed).toEqual([]);
      expect(workspaceReceipt?.workspace?.claim).toBeDefined();

      await writeFile(join(folder, "missing-stop-input"), "ready\n");
      const retried = await Effect.runPromise(fixture.provide(stop));
      expect(retried.receipt.workspace?.state).toBe("stopped");
      expect(retried.receipt.workspace?.claim).toBeUndefined();
    }),
);

test.each(["malformed YAML", "unapproved TypeScript", "a missing Landofile"] as const)(
  "workspace stop reports %s and still stops",
  (scenario) => {
    const warnings: string[] = [];
    const notices: string[] = [];
    return withLocalFixture(
      {
        services,
        routes: false,
        interactive: true,
        onEvent: (event) => {
          const warning = commandWarningFromEvent(event);
          if (warning?.code === "LANDO_EVENTS_SKIPPED") warnings.push(warning.message);
          if (
            event._tag === "message.info" &&
            typeof event.body === "string" &&
            event.body.includes("no Landofile")
          )
            notices.push(event.body);
        },
      },
      async (fixture) => {
        const { folder, stop } = await Effect.runPromise(fixture.provide(runningWorkspace(fixture)));
        switch (scenario) {
          case "malformed YAML":
            await writeFile(join(folder, ".lando.user.yml"), "events: [");
            break;
          case "unapproved TypeScript":
            await writeFile(join(folder, ".lando.user.ts"), "throw new Error('unexpected evaluation');\n");
            break;
          case "a missing Landofile":
            await rm(join(folder, ".lando.yml"));
            await rm(join(folder, ".lando.local.yml"));
            break;
          default:
            scenario satisfies never;
        }
        fixture.interaction.answer = true;

        const { receipt } = await Effect.runPromise(fixture.provide(stop));

        expect(receipt.workspace?.state).toBe("stopped");
        expect(receipt.workspace?.claim).toBeUndefined();
        expect(fixture.interaction.confirmCalls).toEqual([]);
        if (scenario === "a missing Landofile") {
          expect(notices).toEqual([expect.stringContaining(folder)]);
          expect(warnings).toEqual([]);
        } else expect(warnings).toEqual([expect.stringContaining("could not be loaded")]);
      },
    );
  },
);
