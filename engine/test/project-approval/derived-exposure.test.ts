import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { type AppPlan, PortablePath, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import {
  admitProjectExposures,
  projectExposureApprovalLayer,
  recheckProjectExposure,
  rememberProjectExposure,
} from "../../src/project-approval/exposure.ts";
import { planApp } from "../plan-app.ts";

let temp = "";
let landofile = "";
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-derived-exposure-")));
  landofile = join(temp, "project/.lando.yml");
  for (const directory of ["project", "outside", "elsewhere"]) await mkdir(join(temp, directory));
});
afterEach(() => rm(temp, { recursive: true, force: true }));

const app = async (services: string, file = landofile) => {
  await Bun.write(
    landofile,
    `name: derived-exposure\nservices:\n${services}`.replaceAll(
      "OUTSIDE",
      JSON.stringify(join(temp, "outside")),
    ),
  );
  const store = makeTestStateStore().service;
  const run = <A, E>(effect: Effect.Effect<A, E, StateStore>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(StateStore, store)));
  const loaded = await run(loadLandofileFile(file));
  const plan = await Effect.runPromise(
    planApp(
      {
        purpose: "create",
        landofile: loaded,
        providerCapabilities: { ...TestRuntimeProvider.capabilities, artifactBuild: true },
      },
      PluginRegistryLayer.layer,
    ),
  );
  /** The settings a start of these services still asks to review. */
  const review = (services: AppPlan["services"]) => {
    const started = { ...plan, metadata: { ...plan.metadata }, services };
    rememberProjectExposure(started, { landofile: loaded });
    return run(
      recheckProjectExposure(started).pipe(Effect.provide(projectExposureApprovalLayer()), Effect.result),
    ).then((result) =>
      Result.isSuccess(result)
        ? []
        : result.failure._tag === "HostApprovalRequiredError"
          ? result.failure.items.map(({ path }) => path.join("."))
          : [result.failure.message],
    );
  };
  return { plan, review, trust: () => run(admitProjectExposures(loaded)) };
};

const WEB = `  web:
    type: TYPE
    mounts:
      - type: bind
        source: OUTSIDE
        target: /fixture
        readOnly: true
`;

test.each([
  [
    "a prepare job",
    "web-prepare",
    "lando\n    image: alpine:3.22",
    "    build:\n      prepare:\n        - 'true'\n",
  ],
  ["a dependency environment job", "python-env", "python:3.12", ""],
  [
    "a schedule sidecar",
    "web-schedule",
    "lando\n    image: alpine:3.22",
    "    schedule:\n      - name: tick\n        every: '@hourly'\n        run: 'true'\n",
  ],
  [
    "a from: clone",
    "worker",
    "lando\n    image: alpine:3.22",
    "  worker:\n    from: web\n    command: sleep 1\n",
  ],
])("approving a project covers %s", async (_label, derived, type, rest) => {
  const { plan, review, trust } = await app(WEB.replace("TYPE", type) + rest);
  expect(Object.keys(plan.services)).toContain(derived);
  expect(await review(plan.services)).toEqual(["services.web.mounts"]);

  await trust();

  expect(await review(plan.services)).toEqual([]);
  // A start can apply its services in several steps, so each one is also reviewed without the others.
  for (const [name, service] of Object.entries(plan.services))
    expect(await review({ [name]: service })).toEqual([]);
});

test("approving covers a copied relative mount when the project is opened through a link", async () => {
  await symlink(join(temp, "project"), join(temp, "link"));
  const { plan, review, trust } = await app(
    `${WEB.replace("OUTSIDE", "../outside")}  worker:\n    from: web\n    command: sleep 1\n`.replace(
      "TYPE",
      "lando\n    image: alpine:3.22",
    ),
    join(temp, "link/.lando.yml"),
  );
  await trust();
  expect(await review(plan.services)).toEqual([]);
});

test("a derived service answers for every mount its source does not have", async () => {
  const { plan, review, trust } = await app(
    `${WEB.replace("TYPE", "lando\n    image: alpine:3.22")}    build:\n      prepare:\n        - 'true'\n`,
  );
  await trust();
  const name = ServiceName.make("web-prepare");
  const job = plan.services[name];
  const mount = job?.mounts.find(({ target }) => target === "/fixture");
  if (job === undefined || mount?.type !== "bind") throw new Error("Expected the job's copy of the mount.");
  const withMount = (changed: ServicePlan["mounts"][number]) =>
    review({
      ...plan.services,
      [name]: { ...job, mounts: [...job.mounts.filter((each) => each !== mount), changed] },
    });

  expect(await withMount(mount)).toEqual([]);
  for (const changed of [
    { ...mount, source: join(temp, "elsewhere") },
    { ...mount, readOnly: false },
    { ...mount, target: PortablePath.make("/other") },
  ])
    expect(await withMount(changed)).toEqual(["services.web-prepare.mounts"]);
});
