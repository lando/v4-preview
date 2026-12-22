import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { publishPrivateCopy } from "@lando/container-runtime/private-copy-store";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type UnreadableAppliedState,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { scanPrivateCopies } from "../../src/operations/private-copy-gc.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const providerId = ProviderId.make("lando");
const OLD = new Date(Date.now() - 2 * 60 * 60 * 1000);

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-private-copy-gc-"));
  const paths = makeLandoPaths({ userDataRoot: AbsolutePath.make(root) });
  let plans: AppliedAppPlan[] = [];
  let unreadable: readonly UnreadableAppliedState[] = [];
  let inventoryFailure: ProviderUnavailableError | undefined;
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedStateInventory: () =>
      inventoryFailure === undefined ? Effect.succeed({ plans, unreadable }) : Effect.fail(inventoryFailure),
  });
  const layer = Layer.mergeAll(
    Layer.succeed(PathsService, paths),
    BunFileSystem.layer,
    Layer.succeed(RuntimeProviderRegistry, registry),
  );
  const publish = async (contents: string, mode: number, age = OLD) => {
    const { source } = await publishPrivateCopy(root, { contents: new TextEncoder().encode(contents), mode });
    await utimes(dirname(source), age, age);
    return { source, key: basename(dirname(source)) };
  };
  return {
    root,
    layer,
    publish,
    directory: join(root, "file-mode-mounts"),
    setPlans: (next: AppliedAppPlan[]) => {
      plans = next;
    },
    setUnreadable: (next: readonly UnreadableAppliedState[]) => {
      unreadable = next;
    },
    failInventory: (message: string) => {
      inventoryFailure = new ProviderUnavailableError({
        providerId,
        operation: "applied-state",
        message,
        remediation: "Repair the provider state.",
      });
    },
    prepare: (snapshots: Parameters<typeof scanPrivateCopies>[0] = []) =>
      Effect.runPromise(scanPrivateCopies(snapshots).pipe(Effect.provide(layer))).then(({ scan, prune }) => ({
        scan,
        prune: () => Effect.runPromise(prune(snapshots).pipe(Effect.provide(layer))),
      })),
    entries: async () => (await readdir(join(root, "file-mode-mounts")).catch(() => [])).sort(),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
};

const planWithMounts = (mounts: AppliedAppPlan["services"][ServiceName]["mounts"]): AppliedAppPlan => {
  const base = makeAppliedAppPlanFixture();
  const service = Object.values(base.services)[0];
  if (service === undefined) throw new Error("fixture plan has no service");
  return {
    ...base,
    services: { [service.name]: { ...service, mounts } },
  };
};

const runtime = (
  runtimeObservation: Parameters<typeof scanPrivateCopies>[0][number]["runtimeObservation"],
  services: Parameters<typeof scanPrivateCopies>[0][number]["services"] = [],
) => ({ providerId, runtimeObservation, services, appliedPlans: [], volumes: [] });

const fileModePlan = (source: string) =>
  planWithMounts([
    {
      type: "bind",
      source,
      target: PortablePath.make("/etc/config.txt"),
      readOnly: true,
      realization: "passthrough",
      fileMode: 0o600,
    },
  ]);

test.each(["missing", "unobserved", "unavailable"] as const)(
  "does not sweep an old file-mode copy when the provider is not observed (%s)",
  async (state) => {
    const f = await fixture();
    try {
      const old = await f.publish("old source bytes", 0o600);
      const source = join(f.root, "config.txt");
      await writeFile(source, "edited source bytes");
      f.setPlans([fileModePlan(source)]);
      const snapshots = state === "missing" ? [] : [runtime({ state })];
      expect((await f.prepare(snapshots)).scan).toMatchObject({ status: "failed", copies: 0 });
      expect(await f.entries()).toContain(old.key);
    } finally {
      await f.dispose();
    }
  },
);

test("a running container protects its copy even when the bind source is gone", async () => {
  const f = await fixture();
  try {
    const copy = await f.publish("old source bytes", 0o600);
    await f.publish("unused bytes", 0o600);
    const plan = fileModePlan(join(f.root, "deleted.txt"));
    const service = Object.values(plan.services)[0];
    if (service === undefined) throw new Error("fixture plan has no service");
    f.setPlans([plan]);
    const { scan } = await f.prepare([
      runtime({ state: "running" }, [
        {
          app: plan.id,
          appRoot: plan.root,
          service: service.name,
          providerId,
          status: "running",
          containerId: "example",
          publications: { status: "unknown" },
          mounts: {
            status: "present",
            mounts: [{ type: "bind", source: copy.source, target: PortablePath.make("/etc/config.txt") }],
          },
        },
      ]),
    ]);
    expect(scan).toMatchObject({ status: "scanned", copies: 1, referenced: 1 });
    expect((await f.prepare([runtime({ state: "idle" })])).scan).toMatchObject({
      status: "failed",
      copies: 0,
      message: expect.stringContaining(join(f.root, "deleted.txt")),
    });
  } finally {
    await f.dispose();
  }
});

test("a disabled provider's on-disk records prevent the sweep", async () => {
  const f = await fixture();
  try {
    await f.publish("old source bytes", 0o600);
    const paths = makeLandoPaths({ userDataRoot: f.root });
    const directory = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
    await mkdir(directory, { recursive: true });
    expect((await f.prepare()).scan).toMatchObject({ copies: 1 });
    await writeFile(join(directory, "app.json"), "unreadable applied state");
    expect((await f.prepare()).scan).toMatchObject({
      status: "failed",
      copies: 0,
      message: expect.stringContaining("docker"),
    });
  } finally {
    await f.dispose();
  }
});

test("scan offers only unreferenced copies past the grace period; prune removes exactly those", async () => {
  const f = await fixture();
  try {
    const referenced = await f.publish("referenced inline", 0o444);
    const stale = await f.publish("stale copy", 0o644);
    const recent = await f.publish("just claimed", 0o644, new Date());
    f.setPlans([
      planWithMounts([
        {
          type: "inline",
          target: PortablePath.make("/etc/app.conf"),
          content: "referenced inline",
          mode: 0o444,
          readOnly: true,
        },
      ]),
    ]);
    const { scan, prune } = await f.prepare();
    expect(scan).toMatchObject({
      status: "scanned",
      copies: 1,
      staging: 0,
      referenced: 1,
      recent: 1,
      unknown: 0,
    });
    expect(await f.entries()).toContain(stale.key);
    const result = await prune();
    expect(result.outcome).toEqual({ removed: 1, kept: 0, failed: 0, reasons: [] });
    expect(result.scan.copies).toBe(0);
    expect(result.scan.totalBytes).toBeUndefined();
    expect(await f.entries()).toEqual([recent.key, referenced.key].sort());
  } finally {
    await f.dispose();
  }
});

test("an idle engine cannot identify a file-mode copy after its source was edited", async () => {
  const f = await fixture();
  try {
    const source = join(f.root, "config.txt");
    await writeFile(source, "bind contents");
    const copy = await f.publish("original contents", 0o600);
    f.setPlans([
      planWithMounts([
        {
          type: "bind",
          source,
          target: PortablePath.make("/etc/config.txt"),
          readOnly: true,
          realization: "passthrough",
          fileMode: 0o600,
        },
      ]),
    ]);
    const { scan } = await f.prepare([runtime({ state: "idle" })]);
    expect(scan).toMatchObject({ status: "failed", remediation: expect.stringContaining(providerId) });
    expect(await Bun.file(copy.source).exists()).toBe(true);
  } finally {
    await f.dispose();
  }
});

test("stale staging entries are swept; fresh and unknown entries are kept", async () => {
  const f = await fixture();
  try {
    const copy = await f.publish("kept by reference", 0o444);
    f.setPlans([
      planWithMounts([
        {
          type: "inline",
          target: PortablePath.make("/etc/app.conf"),
          content: "kept by reference",
          mode: 0o444,
          readOnly: true,
        },
      ]),
    ]);
    const stagingDir = join(f.directory, `.${copy.key}.123e4567-e89b-12d3-a456-426614174000`);
    await mkdir(stagingDir, { recursive: true });
    await utimes(stagingDir, OLD, OLD);
    const stagingFile = join(dirname(copy.source), `.${copy.key}.123e4567-e89b-12d3-a456-426614174001`);
    await writeFile(stagingFile, "partial");
    await utimes(stagingFile, OLD, OLD);
    await utimes(dirname(copy.source), OLD, OLD);
    const freshStaging = join(f.directory, `.${copy.key}.123e4567-e89b-12d3-a456-426614174002`);
    await writeFile(freshStaging, "in flight");
    await writeFile(join(f.directory, "not-a-copy"), "unknown");
    await writeFile(join(f.directory, ".staging-foreign"), "not ours");
    const { scan, prune } = await f.prepare();
    expect(scan).toMatchObject({ copies: 0, staging: 2, referenced: 1, recent: 1, unknown: 2 });
    const result = await prune();
    expect(result.outcome).toEqual({ removed: 2, kept: 0, failed: 0, reasons: [] });
    expect(await f.entries()).toEqual(
      [".staging-foreign", basename(freshStaging), copy.key, "not-a-copy"].sort(),
    );
    expect(await stat(copy.source)).toBeDefined();
    expect(await Bun.file(stagingFile).exists()).toBe(false);
  } finally {
    await f.dispose();
  }
});

test("a stale copy with staging is counted and removed only once", async () => {
  const f = await fixture();
  try {
    const copy = await f.publish("orphan", 0o444);
    const partial = join(dirname(copy.source), `.${copy.key}.123e4567-e89b-12d3-a456-426614174001`);
    await writeFile(partial, "partial");
    await utimes(partial, OLD, OLD);
    await utimes(dirname(copy.source), OLD, OLD);
    const { scan, prune } = await f.prepare();
    expect(scan).toMatchObject({ copies: 1, staging: 0, totalBytes: 13 });
    expect((await prune()).outcome).toEqual({ removed: 1, kept: 0, failed: 0, reasons: [] });
  } finally {
    await f.dispose();
  }
});

test("an unreadable applied inventory or bind source deletes nothing", async () => {
  const f = await fixture();
  try {
    const stale = await f.publish("stale copy", 0o644);
    f.setUnreadable([{ path: "/state/broken", reason: "unreadable" }]);
    const { scan, prune } = await f.prepare();
    expect(scan).toMatchObject({ status: "failed", copies: 0, staging: 0 });
    expect((await prune()).outcome).toEqual({ removed: 0, kept: 0, failed: 0, reasons: [] });
    expect(await f.entries()).toContain(stale.key);

    f.setUnreadable([]);
    f.setPlans([
      planWithMounts([
        {
          type: "bind",
          source: join(f.root, "gone.txt"),
          target: PortablePath.make("/etc/gone.txt"),
          readOnly: true,
          realization: "passthrough",
          fileMode: 0o600,
        },
      ]),
    ]);
    expect((await f.prepare()).scan).toMatchObject({ status: "failed", copies: 0 });
    expect(await f.entries()).toContain(stale.key);

    f.setPlans([]);
    f.failInventory(`Inventory unavailable while accessing ${stale.source}`);
    const { scan: failedInventory } = await f.prepare();
    expect(failedInventory).toMatchObject({
      status: "failed",
      remediation: "Repair the provider state.",
    });
    expect(JSON.stringify(failedInventory)).not.toContain(stale.key);
    expect(await f.entries()).toContain(stale.key);
  } finally {
    await f.dispose();
  }
});

test.each([false, true])(
  "an observed container keeps its copy across host path translation (%s)",
  async (translated) => {
    const f = await fixture();
    try {
      const copy = await f.publish("bound by orphan", 0o644);
      const { scan } = await Effect.runPromise(
        scanPrivateCopies([
          {
            providerId,
            runtimeObservation: { state: "running" },
            appliedPlans: [],
            services: [
              {
                app: AppId.make("orphan"),
                appRoot: AbsolutePath.make("/missing/orphan"),
                service: ServiceName.make("web"),
                providerId,
                status: "running",
                publications: { status: "unknown" },
                mounts: {
                  status: "present",
                  mounts: [
                    {
                      type: "bind",
                      source: translated
                        ? `/engine-host/file-mode-mounts/${copy.key}/${copy.key}`
                        : copy.source,
                      target: PortablePath.make("/etc/app.conf"),
                      readOnly: true,
                    },
                  ],
                },
              },
            ],
            volumes: [],
          },
        ]).pipe(Effect.provide(f.layer)),
      );
      expect(scan).toMatchObject({ copies: 0, referenced: 1 });
    } finally {
      await f.dispose();
    }
  },
);

test("prune keeps an entry claimed again after confirmation", async () => {
  const f = await fixture();
  try {
    const stale = await f.publish("stale copy", 0o644);
    const { scan, prune } = await f.prepare();
    expect(scan.copies).toBe(1);
    await publishPrivateCopy(f.root, {
      contents: new TextEncoder().encode("stale copy"),
      mode: 0o644,
    });
    const result = await prune();
    expect(result.outcome).toMatchObject({ removed: 0, kept: 1, failed: 0 });
    expect(await f.entries()).toContain(stale.key);
  } finally {
    await f.dispose();
  }
});
