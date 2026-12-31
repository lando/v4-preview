import { expect, test } from "bun:test";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityRedactor } from "@lando/sdk/command-result";
import { AbsolutePath, PortablePath, ProviderId, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Schema, Stream } from "effect";
import { makeProviderDataPlane, volumeWitnessImage } from "../src/data-plane.ts";
import { dockerLifecycleDialect } from "../src/dialect.ts";
import { withSeedVolumePreparation } from "../src/seed-volume-preparation.ts";
import { VOLUME_ARCHIVE_MOUNT } from "../src/volume-archive.ts";
import { echoHelperPull } from "./helper-pull-support.ts";
import { replacementStorageUuid, storageMarker } from "./support/fake-engine-assets.ts";
import { seedFixture, seedReceipt, seedSnapshot } from "./support/seed-volume-preparation.ts";
import { bringUp } from "./support/service-creation.ts";

const provider = ProviderId.make("podman");
const root = AbsolutePath.make("/seed-target");
const stores = ["selected", "unselected"];
const plan = makeExecutableAppPlanFixture({
  root,
  provider,
  identity: planAppIdentity({ root }),
  stores: stores.map((name) => ({ name, scope: "app", kind: "data" })),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      provider,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      projectUser: { name: "project", uid: 1001, gid: 1001 },
      mounts: stores.flatMap((store) => [
        {
          type: "volume" as const,
          store,
          target: PortablePath.make(`/${store}`),
          readOnly: false,
          initialization: {
            owner: "user" as const,
            user: "1001:1001",
            mode: 0o770,
            mountParents: [PortablePath.make(`/${store}/cache/pkg`)],
          },
        },
        { type: "tmpfs" as const, target: PortablePath.make(`/${store}/cache/pkg/deps`), readOnly: false },
      ]),
    }),
  },
});
const create = Schema.decodeUnknownSync(
  Schema.Struct({
    Cmd: Schema.Array(Schema.String),
    HostConfig: Schema.Struct({ UsernsMode: Schema.optionalKey(Schema.String) }),
  }),
);
const initializer = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      targets: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          mode: Schema.String,
          recursive: Schema.Boolean,
          mountParents: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
);

const scenarios = ["fresh", "merge", "occupied", "late", "link", "substitute"] as const;
const engineSwitch = "engine switches during parent image acquisition";
type Scenario = (typeof scenarios)[number] | typeof engineSwitch;

const exercise = async (dir: string, transport: "archive" | "native", scenario: Scenario) => {
  const cwd = join(dir, "selected");
  const source = join(dir, "snapshot");
  for (const name of [...stores, "snapshot"]) mkdirSync(join(dir, name));
  const owner = statSync(cwd);
  // Prefer a distinct available group so inheriting the helper's own gid cannot pass.
  const gid = process.getgroups?.().find((group) => group !== owner.gid) ?? owner.gid;
  if (scenario === "link") {
    mkdirSync(join(source, "elsewhere"));
    symlinkSync("elsewhere", join(source, "cache"));
  } else if (scenario === "merge") {
    mkdirSync(join(source, "cache"));
    chmodSync(join(source, "cache"), 0o751);
    writeFileSync(join(source, "cache/payload"), "checkpoint");
  }
  chmodSync(source, 0o750);
  writeFileSync(join(source, "data"), "seed");
  const archive = Bun.spawnSync(["tar", "-cf", "-", "."], { cwd: source });
  expect(archive.exitCode).toBe(0);
  const { fake, options, state } = seedFixture(plan);
  const snapshot = seedSnapshot(fake, provider);
  const namespaces: string[] = [];
  fake.observers.set("container.create", ({ body, path }) => {
    const { Cmd, HostConfig } = create(body);
    if (HostConfig.UsernsMode !== undefined) namespaces.push(HostConfig.UsernsMode);
    if (path.startsWith("/containers/create?name=lando-volinit-")) {
      // Model the static initializer's root modes and mkdirat calls on disposable mounts.
      for (const target of initializer(Cmd[0]).targets) {
        expect(target.recursive).toBe(target.path === "/unselected");
        chownSync(join(dir, target.path), owner.uid, gid);
        chmodSync(join(dir, target.path), Number.parseInt(target.mode, 8));
        for (const parent of target.mountParents ?? []) mkdirSync(join(dir, parent), { recursive: true });
      }
      return;
    }
    if (scenario === "substitute" && Cmd[0] === "bun") {
      const [name] = readdirSync(cwd);
      if (!name) throw new Error("Missing staged seed");
      const stage = join(cwd, name);
      renameSync(stage, join(dir, "original"));
      mkdirSync(stage);
      writeFileSync(join(stage, "foreign"), "untouched");
    }
    const args = Cmd.map((arg) =>
      arg.replaceAll(VOLUME_ARCHIVE_MOUNT, ".").replaceAll("/snapshot", "../snapshot"),
    );
    const command =
      Cmd[0] === "sh" ? ["bash", "-c", `sync() { :; }\n${args[2]}`] : [process.execPath, ...args.slice(1)];
    const { exitCode, stderr } = Bun.spawnSync(command, { cwd, stdin: archive.stdout });
    if (exitCode === null) throw new Error("Seed helper terminated");
    fake.containers.behavior = { exitCode, stderr };
  });
  const replacement = storageMarker(replacementStorageUuid);
  const pullHelperImage = echoHelperPull();
  const plane = makeProviderDataPlane({
    providerId: provider,
    api: fake.api,
    capabilities: { volumeSnapshot: "native", volumeArchive: true },
    redactor: identityRedactor,
    pullHelperImage: (ref) =>
      pullHelperImage(ref).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (scenario === engineSwitch && ref === volumeWitnessImage.ref)
              fake.assets.storageIdentity = replacement;
          }),
        ),
      ),
  });
  const target = { app: plan.id, store: "selected" };
  const occupy = () => mkdirSync(join(cwd, "cache/pkg"), { recursive: true });
  let committing = false;
  const beforeCommit = Effect.sync(() => {
    committing = true;
    if (scenario === "late") occupy();
  });
  const result = await Effect.runPromise(
    withSeedVolumePreparation(
      {
        plan,
        wholeVolumes: new Set([target.store]),
        seed: (facts) =>
          Effect.scoped(
            Effect.gen(function* () {
              for (const fact of facts) {
                const receipt = yield* seedReceipt(state.service, fact).pipe(Effect.orDie);
                expect(yield* receipt.read.pipe(Effect.orDie)).toMatchObject({
                  root: "initialized",
                  state: { _tag: "fresh" },
                });
              }
              const fact = facts.find(({ nativeName }) => nativeName === target.store);
              if (!fact) throw new Error("Missing selected volume");
              if (scenario === "occupied") occupy();
              if (transport === "archive")
                return yield* plane.importVolume({
                  target,
                  archive: Stream.make(archive.stdout),
                  beforeCommit,
                });
              yield* plane.restoreVolume(
                { target, expectedTargetGeneration: fact.generation, snapshot },
                { beforeCommit },
              );
            }),
          ),
      },
      bringUp(plan, { ...options, dialect: dockerLifecycleDialect }),
    ).pipe(Effect.provide(state.layer), Effect.result),
  );
  expect(readdirSync(join(dir, "unselected/cache/pkg"))).toEqual([]);
  if (scenario === engineSwitch) {
    expect(fake.assets.storageIdentity).toBe(replacement);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", operation: "restoreVolume" },
    });
    const [stage] = readdirSync(cwd);
    if (!stage) throw new Error("Missing staged seed");
    expect(readFileSync(join(cwd, stage, "data"), "utf8")).toBe("seed");
    expect(readdirSync(join(cwd, stage))).not.toContain("cache");
    expect(fake.containers.history.some(({ config }) => config.Image === volumeWitnessImage.ref)).toBe(false);
    expect(committing).toBe(false);
    return;
  }
  if (scenario === "fresh" || scenario === "merge") {
    expect(result._tag).toBe("Success");
    if (scenario === "merge") expect(readFileSync(join(cwd, "cache/payload"), "utf8")).toBe("checkpoint");
    expect(readFileSync(join(cwd, "data"), "utf8")).toBe("seed");
    expect(statSync(cwd).mode & 0o777).toBe(0o750);
    expect(statSync(join(cwd, "cache")).mode & 0o777).toBe(scenario === "merge" ? 0o751 : 0o770);
    const parent = statSync(join(cwd, "cache/pkg"));
    expect(parent.mode & 0o777).toBe(0o770);
    expect([parent.uid, parent.gid]).toEqual([owner.uid, gid]);
    expect(namespaces).toEqual(["keep-id:uid=1001,gid=1001", "keep-id:uid=1001,gid=1001"]);
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", details: { phase: "extract" } },
    });
    expect(committing).toBe(scenario === "late");
    if (scenario === "substitute") {
      const [name] = readdirSync(cwd);
      const foreign = join(cwd, name ?? "");
      expect(readdirSync(foreign)).toEqual(["foreign"]);
      expect(readFileSync(join(foreign, "foreign"), "utf8")).toBe("untouched");
      return;
    }
    expect(readdirSync(cwd, { recursive: true })).toEqual(scenario === "link" ? [] : ["cache", "cache/pkg"]);
  }
};

for (const transport of ["archive", "native"] as const) {
  test.each(transport === "native" ? ([...scenarios, engineSwitch] as const) : scenarios)(
    `${transport} whole-volume seed with nested mount parents: %s`,
    async (scenario) => {
      const dir = mkdtempSync(join(tmpdir(), "lando-seed-parents-"));
      try {
        await exercise(dir, transport, scenario);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}
