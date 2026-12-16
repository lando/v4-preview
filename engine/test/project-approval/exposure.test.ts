import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { AbsolutePath, PortablePath } from "@lando/sdk/schema";
import { EnvironmentValueResolver, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import {
  admitProjectExposures,
  projectExposureApprovalLayer,
  recheckProjectExposure,
  rememberProjectExposure,
  requireProjectExposure,
} from "../../src/project-approval/exposure.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { session, unusedResolver } from "../lifecycle/activation-apply-support.ts";
import { withHarness } from "../lifecycle/service-certificates-support.ts";

test("review distinguishes ordinary bind mounts from external sources and privilege", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-approval-exposure-")));
  const appRoot = join(temp, "project");
  const outside = join(temp, "external-fixture");
  const file = join(appRoot, ".lando.yml");
  const link = join(appRoot, "selected-fixture");
  try {
    await mkdir(appRoot);
    await mkdir(outside);
    const syntheticStore = makeTestStateStore().service;
    const config = (source: string, privileged: boolean) =>
      [
        "name: approval-exposure-demo",
        "services:",
        "  web:",
        "    type: lando",
        `    privileged: ${privileged}`,
        "    mounts:",
        "      - type: bind",
        `        source: ${JSON.stringify(source)}`,
        "        target: /fixture",
        "        readOnly: true",
        "",
      ].join("\n");
    const verify = Effect.gen(function* () {
      const authorize = yield* requireProjectExposure;
      if (authorize === undefined) return yield* Effect.die("missing project exposure policy");
      yield* authorize({ landofile: yield* loadLandofileFile(file) });
    }).pipe(
      Effect.provide(projectExposureApprovalLayer()),
      Effect.provideService(StateStore, syntheticStore),
    );
    await Bun.write(file, config("./in-project-fixture", false));
    await Effect.runPromise(verify);
    await symlink(outside, link, "junction");
    await Bun.write(file, config("./selected-fixture", true));
    const refusal = await Effect.runPromise(Effect.flip(verify));
    expect(refusal._tag).toBe("HostApprovalRequiredError");
    await Effect.runPromise(
      Effect.flatMap(loadLandofileFile(file), admitProjectExposures).pipe(
        Effect.provideService(StateStore, syntheticStore),
      ),
    );
    await Effect.runPromise(verify);
    const changedSource = join(temp, "changed-fixture");
    await mkdir(changedSource);
    await rm(link);
    await symlink(changedSource, link, "junction");
    const changed = await Effect.runPromise(Effect.flip(verify));
    expect(changed._tag).toBe("HostApprovalRequiredError");
    if (changed._tag === "HostApprovalRequiredError") expect(changed.items[0]?.kind).toBe("bind-mount");
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test("retained Compose security, mount includes, and host commands require live project evidence", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-retained-exposure-")));
  const root = join(temp, "project");
  const outside = join(temp, "synthetic-external");
  const link = join(root, "selected-fixture");
  try {
    await mkdir(root);
    await mkdir(outside);
    await symlink(outside, link, "junction");
    const verify = (service: ReturnType<typeof makeServicePlanFixture>) =>
      recheckProjectExposure(
        makeAppPlanFixture({ root: AbsolutePath.make(root), services: { [service.name]: service } }),
      ).pipe(
        Effect.provide(projectExposureApprovalLayer()),
        Effect.provideService(StateStore, makeTestStateStore().service),
      );
    const mount = {
      type: "bind",
      role: "app",
      source: root,
      target: PortablePath.make("/project"),
      readOnly: true,
      realization: "passthrough",
    } as const;
    await Effect.runPromise(verify(makeServicePlanFixture({ mounts: [mount] })));
    const bindError = await Effect.runPromise(
      Effect.flip(verify(makeServicePlanFixture({ mounts: [{ ...mount, includes: ["selected-fixture"] }] }))),
    );
    expect(bindError.items[0]).toMatchObject({ kind: "bind-mount" });

    await Effect.runPromise(
      verify(makeServicePlanFixture({ extensions: { compose: { privileged: false } } })),
    );
    const securityError = await Effect.runPromise(
      Effect.flip(verify(makeServicePlanFixture({ extensions: { compose: { privileged: true } } }))),
    );
    expect(securityError.items[0]).toMatchObject({
      kind: "container-security",
      path: ["services", "web", "privileged"],
    });

    const readiness = { executionTarget: "host", intervalSeconds: 1, timeoutSeconds: 1, retries: 1 } as const;
    await Effect.runPromise(verify(makeServicePlanFixture({ readiness: { ...readiness, kind: "tcp" } })));
    const probeError = await Effect.runPromise(
      Effect.flip(verify(makeServicePlanFixture({ readiness: { ...readiness, kind: "command" } }))),
    );
    expect(probeError.items[0]).toMatchObject({ kind: "readiness-command" });
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test("the Compose settings selected by the service planner are reviewed with the live project", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-compose-exposure-")));
  try {
    const file = join(root, ".lando.yml");
    await Bun.write(
      file,
      "name: compose-exposure\nservices:\n  web:\n    type: lando\n    privileged: false\n",
    );
    const landofile = await Effect.runPromise(loadLandofileFile(file));
    const service = makeServicePlanFixture({ extensions: { compose: { privileged: true } } });
    const plan = makeAppPlanFixture({ root: AbsolutePath.make(root), services: { [service.name]: service } });
    const store = makeTestStateStore().service;
    rememberProjectExposure(plan, { landofile });
    const verify = (decision?: () => Effect.Effect<boolean>) =>
      recheckProjectExposure(plan).pipe(
        Effect.provide(projectExposureApprovalLayer(undefined, decision)),
        Effect.provideService(StateStore, store),
      );
    const denied = await Effect.runPromise(Effect.flip(verify()));
    expect(denied.items).toEqual([
      { kind: "container-security", file, path: ["services", "web", "privileged"] },
    ]);
    await Effect.runPromise(verify(() => Effect.succeed(true)));
    await Effect.runPromise(verify());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("retained activation requires a live exposure receipt before mounting or journaling provider dispatch", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-journal-exposure-")));
  try {
    await withHarness(async (harness) => {
      const file = join(root, ".lando.yml");
      await Bun.write(
        file,
        "name: retained-exposure\nservices:\n  web:\n    type: lando\n    privileged: true\n",
      );
      const landofile = await Effect.runPromise(loadLandofileFile(file));
      const service = makeServicePlanFixture({ extensions: { compose: { privileged: true } } });
      const plan = makeAppPlanFixture({
        root: AbsolutePath.make(root),
        services: { [service.name]: service },
      });
      const { certificates } = await Effect.runPromise(harness.run(plan));
      const store = makeTestStateStore().service;
      const calls: string[] = [];
      const mark = (stage: string) => Effect.sync(() => void calls.push(stage));
      const provider = await Effect.runPromise(
        prepareProvider({
          ...TestRuntimeProvider,
          apply: () => mark("apply").pipe(Effect.as({ changed: true })),
        }),
      );
      rememberProjectExposure(plan, { landofile });
      const receive = recheckProjectExposure(plan, "lookup-only").pipe(
        Effect.provideService(requireProjectExposure, () => mark("ambient approval")),
        Effect.provideService(StateStore, store),
      );
      const activate = applyActivation({
        plan,
        certificates,
        provider,
        reconcile: false,
        environment: session,
        applyJournal: { recordIntent: mark("intent"), complete: mark("complete") },
      }).pipe(
        Effect.provideService(StateStore, store),
        Effect.provideService(EnvironmentValueResolver, unusedResolver),
        Effect.provideService(HostMountPoints, { prepare: () => mark("mount") }),
      );
      const result = await Effect.runPromise(Effect.result(activate));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "HostApprovalRequiredError", items: [{ kind: "container-security", file }] },
      });
      expect((await Effect.runPromise(Effect.flip(receive)))._tag).toBe("HostApprovalRequiredError");
      expect(calls).toEqual([]);

      await Effect.runPromise(
        admitProjectExposures(landofile).pipe(Effect.provideService(StateStore, store)),
      );
      await Effect.runPromise(receive);
      await Effect.runPromise(
        activate.pipe(
          Effect.provide(projectExposureApprovalLayer()),
          Effect.provideService(StateStore, store),
        ),
      );
      expect(calls).toEqual(["mount", "intent", "apply", "complete"]);
    });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
