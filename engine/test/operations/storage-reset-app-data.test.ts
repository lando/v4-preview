import { expect, test } from "bun:test";
import {
  AbsoluteContainerPath,
  type AppPlan,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { versionedService } from "./data-version-support.ts";
import { byTag, web } from "./start-progress-topology-support.ts";
import {
  container,
  database,
  db,
  dbStore,
  desired,
  fixture,
  prerequisite,
  queue,
  resetProvider,
  volumeMount,
} from "./storage-reset-app-support.ts";

test("service reset keeps a shared store while a path reset discloses and replaces both holders", async () => {
  const sharedStore = "shared-data";
  const sharedMount = volumeMount(sharedStore, "/shared");
  const wanted: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [db]: makeServicePlanFixture({ ...database, mounts: [...database.mounts, sharedMount] }),
      [queue]: makeServicePlanFixture({ ...prerequisite, mounts: [...prerequisite.mounts, sharedMount] }),
    },
    stores: [...desired.stores, { name: sharedStore, kind: "data", scope: "service" }],
    primaryService: desired.primaryService,
  });
  const app = fixture({ wanted });
  await app.seed();
  const sharedBefore = await app.generation(sharedStore);
  const queueBefore = await app.inspect(queue);

  const serviceReset = await app.reset();

  expect(serviceReset.storage.kept).toEqual([
    expect.objectContaining({ store: sharedStore, disposition: "protected", reason: "shared" }),
  ]);
  expect(sharedBefore).toBeString();
  expect(await app.generation(sharedStore)).toBe(sharedBefore);
  expect((await app.inspect(queue)).containerId).toBe(queueBefore.containerId);

  const dbBefore = await app.inspect(db);
  const privateBefore = await app.generation(dbStore);
  const path = { services: [db], scope: { kind: "targets", targets: ["/shared"] } } as const;
  const preview = await app.preview(path);
  expect(preview.recreated).toEqual([queue]);
  const pathReset = await app.reset({
    ...path,
    approved: { stores: [sharedStore], holders: preview.holders },
  });

  expect(pathReset.storage.reset).toEqual([
    expect.objectContaining({ store: sharedStore, previous: "removed", fresh: "created" }),
  ]);
  expect(await app.generation(sharedStore)).not.toBe(sharedBefore);
  expect(await app.generation(dbStore)).toBe(privateBefore);
  for (const [name, before] of [
    [db, dbBefore],
    [queue, queueBefore],
  ] as const) {
    const running = await app.inspect(name);
    expect(running.status).toBe("running");
    expect(running.containerId).not.toBe(before.containerId);
  }
});

const prepare = ServiceName.make("python-env");
const worker = ServiceName.make("worker");
const venv = "python-env-data";
const path = "/app/.venv";
const venvMount = volumeMount(venv, path);
const packages = ["requests==2.32.5", "rich==14.2.0"];

test.each(["targets", "service"] as const)(
  "reset rebuilds a dependency environment from its declared inputs (%s scope)",
  async (scope) => {
    const provider = resetProvider();
    const consumers = scope === "targets" ? [web.name, worker] : [web.name];
    const job: ServicePlan = makeServicePlanFixture({
      ...prerequisite,
      name: prepare,
      command: ["install-dependencies", ...packages],
      mounts: [venvMount],
      provenance: { clonedBy: { feature: "dependency-environment", from: web.name } },
      extensions: { [DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]: { kind: "python", consumers } },
    });
    const wanted: AppPlan = makeAppPlanFixture({
      ...desired,
      services: {
        ...Object.fromEntries(
          consumers.map((name) => [
            name,
            makeServicePlanFixture({
              ...web,
              name,
              mounts: [venvMount],
              dependsOn: [{ service: prepare, condition: "service_completed_successfully", required: true }],
            }),
          ]),
        ),
        [prepare]: job,
      },
      stores: [{ name: venv, kind: "data", scope: "app" }],
      primaryService: desired.primaryService,
    });
    const mounted = {
      owner: { app: wanted.id, plan: wanted },
      image: "alpine:3.20",
      mounts: [volumeMount(venv, "/data")],
      remove: true,
    };
    const read = provider.run({ ...mounted, command: ["sh", "-c", "cat /data/payload"] });
    const write = (content: string) =>
      provider.run({
        ...mounted,
        command: ["sh", "-c", "cat > /data/payload"],
        stdinStream: Stream.toAsyncIterable(Stream.make(new TextEncoder().encode(content))),
      });
    const app = fixture({
      wanted,
      provider,
      harness: {
        apply: (plan, options) =>
          Effect.gen(function* () {
            const before = yield* Effect.option(provider.inspect(container(prepare)));
            const result = yield* provider.apply(plan, options);
            const declared = plan.services[prepare]?.command;
            if (declared?.[0] !== "install-dependencies") return result;
            const runtime = yield* provider.inspect(container(prepare));
            // The fake cannot execute the prepare image; model its install into the mounted volume.
            if (before.valueOrUndefined?.containerId !== runtime.containerId) {
              const { stdout } = yield* read;
              const installed = new Set([...stdout.split("\n").filter(Boolean), ...declared.slice(1)]);
              yield* write([...installed].join("\n"));
            }
            return result;
          }),
      },
    });
    await app.seed();
    const dirty = [...packages, "extra-package==1.0.0"].join("\n");
    await Effect.runPromise(Effect.scoped(write(dirty)));
    expect((await Effect.runPromise(Effect.scoped(read))).stdout).toBe(dirty);
    const previousJob = await app.inspect(prepare);
    const previousConsumers = await Promise.all(consumers.map(app.inspect));

    const preview = await app.preview({
      services: [web.name],
      scope: scope === "service" ? { kind: "service" } : { kind: "targets", targets: [path] },
    });
    expect(preview.recreated).toEqual(scope === "targets" ? [prepare, worker] : [prepare]);
    const reset = await app.reset({
      services: [web.name],
      scope: scope === "service" ? { kind: "service" } : { kind: "targets", targets: [path] },
    });

    expect(reset.storage.reset).toEqual([
      expect.objectContaining({
        store: venv,
        role: "dependency-environment",
        previous: "removed",
        fresh: "created",
      }),
    ]);
    const rebuilt = await app.inspect(prepare);
    expect(rebuilt).toMatchObject({ status: "exited", exitCode: 0 });
    expect(rebuilt.containerId).not.toBe(previousJob.containerId);
    for (const previous of previousConsumers) {
      const running = await app.inspect(previous.service);
      expect(running.status).toBe("running");
      expect(running.containerId).not.toBe(previous.containerId);
    }
    expect((await Effect.runPromise(Effect.scoped(read))).stdout.split("\n")).toEqual(packages);
  },
);

test("plain start and a home-only reset refuse a downgrade that a data reset admits", async () => {
  const provider = resetProvider();
  const home = "db-home";
  const homePath = "/home/lando";
  const versioned = (image: string): AppPlan =>
    makeAppPlanFixture({
      ...desired,
      services: {
        ...desired.services,
        [db]: versionedService(
          {
            ...database,
            mounts: [volumeMount(home, homePath)],
            home: { state: "persisted", target: AbsoluteContainerPath.make(homePath), store: home },
          },
          { image, store: dbStore },
        ),
      },
      stores: [...desired.stores, { name: home, kind: "data", scope: "service" }],
      primaryService: desired.primaryService,
    });
  const wanted = versioned("10.11");
  const prior = versioned("11.4");
  const observeBoundVolume = provider.observeBoundVolume;
  if (observeBoundVolume === undefined) throw new Error("expected a provider with bound-volume observation");
  const appliedImages: string[] = [];
  const app = fixture({
    wanted,
    prior,
    provider,
    harness: {
      exec: (target, spec) =>
        target.service === db && spec.command.includes("/var/lib/mysql/mariadb_upgrade_info")
          ? Effect.succeed({ exitCode: 0, stdout: "+11.4.13-MariaDB\n\0", stderr: "" })
          : provider.exec(target, spec),
      providerOverrides: {
        capabilities: { ...provider.capabilities, serviceExec: true },
        observeBoundVolume,
      },
      apply: (plan, options) =>
        provider.apply(plan, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const image = plan.services[db]?.artifact;
              if (image?.kind === "ref") appliedImages.push(image.ref);
            }),
          ),
        ),
    },
  });
  await app.seed();
  const before = await app.resources();
  const homeBefore = await app.generation(home);

  const plain = await Effect.runPromise(
    Effect.flip(startApp({ services: [db] }, app.target).pipe(Effect.provide(app.layer))),
  );
  const homeOnly = await app.refuse({
    services: [db],
    scope: { kind: "targets", targets: [homePath] },
  });
  expect(plain).toMatchObject({ _tag: "ServiceDataVersionError" });
  expect(homeOnly).toMatchObject({ _tag: "ServiceDataVersionError" });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);

  const reset = await app.reset();

  expect(reset.storage.reset).toEqual([
    expect.objectContaining({ store: dbStore, previous: "removed", fresh: "created" }),
  ]);
  expect(reset.storage.kept).toEqual([expect.objectContaining({ store: home, reason: "home" })]);
  expect(await app.generation(home)).toBe(homeBefore);
  expect(appliedImages).toEqual(["mariadb:10.11"]);
  expect(await app.inspect(db)).toMatchObject({ status: "running" });
});
