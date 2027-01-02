import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import { AbsolutePath, ContainerUser, ServiceName } from "@lando/sdk/schema";
import { ProcessRunner, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect, Stream } from "effect";
import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { admitProjectExposures, rememberProjectExposure } from "../../src/project-approval/exposure.ts";
import { planWith } from "../services/build-app-runner-test-support.ts";

test.each(["host", "user"])("readiness dispatch honors %s execution", async (mode) => {
  // Given
  const web = ServiceName.make("web");
  const check = {
    kind: "command",
    command: ["ready", "$HOME"],
    intervalSeconds: 0,
    timeoutSeconds: 1,
    retries: 1,
    ...(mode === "host" ? { executionTarget: "host" as const } : { user: ContainerUser.make("1001:1002") }),
  } as const;
  const root = await mkdtemp(join(tmpdir(), "lando-readiness-approval-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, ".lando.yml");
  await Bun.write(
    file,
    `name: readiness-approval
services:
  web:
    type: compose
    image: alpine
    readiness:
      target: host
      command: [ready, "$HOME"]
`,
  );
  const landofile = await Effect.runPromise(loadLandofileFile(file));
  const plan = { ...planWith({ web: [] }, { web: { readiness: check } }), root: AbsolutePath.make(root) };
  if (mode === "host") rememberProjectExposure(plan, { landofile });
  const store = makeTestStateStore().service;
  const calls: unknown[] = [];
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed({
        app: plan.id,
        service: web,
        providerId: plan.provider,
        status: "running" as const,
        publications: { status: "unknown" as const },
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
      }),
    exec: (
      target: Parameters<typeof TestRuntimeProvider.exec>[0],
      command: Parameters<typeof TestRuntimeProvider.exec>[1],
    ) => {
      calls.push({ target, command });
      return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
    },
  };
  // When
  const wait = (target: typeof plan, explicitRoot?: string) =>
    waitForServiceReadiness({ provider, plan: target, services: [web] }).pipe(
      Effect.provide(projectApprovalLayer(explicitRoot)),
      Effect.provideService(StateStore, store),
      Effect.provideService(
        ProcessRunner,
        ProcessRunner.of({
          run: (options) => {
            calls.push(options);
            return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
          },
          stream: () => Stream.empty,
          streamWithExit: () => Stream.empty,
        }),
      ),
    );

  if (mode === "host") {
    expect((await Effect.runPromise(Effect.flip(wait(plan))))._tag).toBe("HostApprovalRequiredError");
    expect(calls).toEqual([]);
    await Effect.runPromise(
      admitProjectExposures({ landofile }).pipe(Effect.provideService(StateStore, store)),
    );
    const service = plan.services[web];
    if (service === undefined) throw new Error("Missing readiness test service");
    const changed = {
      ...plan,
      services: {
        ...plan.services,
        [web]: { ...service, readiness: { ...check, command: ["changed-fixture"] } },
      },
    };
    expect(await Effect.runPromise(Effect.flip(wait(changed)))).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [expect.objectContaining({ kind: "readiness-command" })],
    });
    const authoredHost = await Bun.file(file).text();
    await Bun.write(file, authoredHost.replace("target: host", "target: service"));
    const authoredService = await Effect.runPromise(loadLandofileFile(file));
    const retainedHost = { ...plan, metadata: { ...plan.metadata } };
    rememberProjectExposure(retainedHost, { landofile: authoredService });
    expect(await Effect.runPromise(Effect.flip(wait(retainedHost, root)))).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [
        expect.objectContaining({
          kind: "readiness-command",
          path: ["services", web, "readiness", "command"],
        }),
      ],
    });
    expect(calls).toEqual([]);
    await Bun.write(file, authoredHost);
    const { readiness, ...withoutReadiness } = service;
    const fallback = {
      ...plan,
      services: { ...plan.services, [web]: { ...withoutReadiness, healthcheck: readiness ?? check } },
    };
    expect(await Effect.runPromise(Effect.flip(wait(fallback)))).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: expect.arrayContaining([
        expect.objectContaining({ path: ["services", web, "healthcheck", "command"] }),
      ]),
    });
    expect(calls).toEqual([]);
  }
  if (mode === "host") {
    const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check permission." });
    const invocation = { authorizeSecret: () => Effect.void, authorizeHost: () => Effect.fail(denied) };
    expect(
      await Effect.runPromise(
        wait(plan).pipe(Effect.provideService(ExecutionAdmission, invocation), Effect.flip),
      ),
    ).toBe(denied);
    expect(calls).toEqual([]);
  }
  const rows = await Effect.runPromise(wait(plan));
  // Then
  expect(rows[0]?.state).toBe("ready");
  expect(calls).toEqual(
    mode === "host"
      ? [{ cmd: "ready", args: ["$HOME"], cwd: plan.root, capture: true }]
      : [
          {
            target: { app: plan.id, service: web, plan, user: "1001:1002" },
            command: { command: ["ready", "$HOME"], raw: true },
          },
        ],
  );
});
