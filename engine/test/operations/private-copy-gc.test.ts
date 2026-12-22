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
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { prunePrivateCopies, scanPrivateCopies } from "../../src/operations/private-copy-gc.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const providerId = ProviderId.make("lando");
const OLD = new Date(Date.now() - 2 * 60 * 60 * 1000);

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-private-copy-gc-"));
  const paths = makeLandoPaths({ userDataRoot: AbsolutePath.make(root) });
  let plans: AppliedAppPlan[] = [];
  let unreadable: Array<{ path: string; reason: "unreadable" }> = [];
  let inventoryFails = false;
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedStateInventory: () =>
      inventoryFails
        ? Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "applied-state",
              message: "inventory unavailable",
              remediation: "Repair the provider state.",
            }),
          )
        : Effect.succeed({ plans, unreadable }),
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
    setUnreadable: (next: Array<{ path: string; reason: "unreadable" }>) => {
      unreadable = next;
    },
    failInventory: () => {
      inventoryFails = true;
    },
    scan: (snapshots: Parameters<typeof scanPrivateCopies>[0] = []) =>
      Effect.runPromise(scanPrivateCopies(snapshots).pipe(Effect.provide(layer))),
    prune: (confirmed: Parameters<typeof prunePrivateCopies>[0]) =>
      Effect.runPromise(prunePrivateCopies(confirmed, []).pipe(Effect.provide(layer))),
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
      expect(await f.scan(snapshots)).toMatchObject({ status: "failed", copies: [] });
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
    const unrelated = await f.publish("unused bytes", 0o600);
    const plan = fileModePlan(join(f.root, "deleted.txt"));
    const service = Object.values(plan.services)[0];
    if (service === undefined) throw new Error("fixture plan has no service");
    f.setPlans([plan]);
    const scan = await f.scan([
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
    expect(scan).toMatchObject({ status: "scanned", copies: [unrelated.key], referenced: 1 });
    expect(await f.scan([runtime({ state: "idle" })])).toMatchObject({
      status: "failed",
      copies: [],
      message: expect.stringContaining(join(f.root, "deleted.txt")),
    });
  } finally {
    await f.dispose();
  }
});

test("a disabled provider's on-disk records prevent the sweep", async () => {
  const f = await fixture();
  try {
    const stale = await f.publish("old source bytes", 0o600);
    const paths = makeLandoPaths({ userDataRoot: f.root });
    const directory = join(paths.pluginStateDir("@lando/provider-docker"), "applied-plans");
    await mkdir(directory, { recursive: true });
    expect(await f.scan()).toMatchObject({ copies: [stale.key] });
    await writeFile(join(directory, "app.json"), "unreadable applied state");
    expect(await f.scan()).toMatchObject({
      status: "failed",
      copies: [],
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
    const scan = await f.scan();
    expect(scan).toMatchObject({
      status: "scanned",
      copies: [stale.key],
      staging: [],
      referenced: 1,
      recent: 1,
      unknown: 0,
    });
    // Reporting removes nothing.
    expect(await f.entries()).toContain(stale.key);
    const result = await f.prune(scan);
    expect(result.outcomes).toEqual([{ entry: stale.key, outcome: "removed" }]);
    expect(result.scan.copies).toEqual([]);
    expect(result.scan.totalBytes).toBeUndefined();
    expect(await f.entries()).toEqual([recent.key, referenced.key].sort());
  } finally {
    await f.dispose();
  }
});

test("a file-mode bind references the copy of its source file's current bytes", async () => {
  const f = await fixture();
  try {
    const source = join(f.root, "config.txt");
    await writeFile(source, "bind contents");
    const copy = await f.publish("bind contents", 0o600);
    const otherMode = await f.publish("bind contents", 0o644);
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
    const scan = await f.scan([runtime({ state: "idle" })]);
    expect(scan.copies).toEqual([otherMode.key]);
    expect(scan.referenced).toBe(1);
    expect(copy.key).not.toBe(otherMode.key);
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
    const scan = await f.scan();
    expect([...scan.staging].sort()).toEqual(
      [basename(stagingDir), `${copy.key}/${basename(stagingFile)}`].sort(),
    );
    expect(scan).toMatchObject({ copies: [], referenced: 1, recent: 1, unknown: 2 });
    const result = await f.prune(scan);
    expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual(["removed", "removed"]);
    expect(await f.entries()).toEqual(
      [".staging-foreign", basename(freshStaging), copy.key, "not-a-copy"].sort(),
    );
    expect(await stat(copy.source)).toBeDefined();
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
    const scan = await f.scan();
    expect(scan).toMatchObject({ copies: [copy.key], staging: [], totalBytes: 13 });
    expect((await f.prune(scan)).outcomes).toEqual([{ entry: copy.key, outcome: "removed" }]);
  } finally {
    await f.dispose();
  }
});

test("an unreadable applied inventory or bind source deletes nothing", async () => {
  const f = await fixture();
  try {
    const stale = await f.publish("stale copy", 0o644);
    f.setUnreadable([{ path: "/state/broken", reason: "unreadable" }]);
    let scan = await f.scan();
    expect(scan).toMatchObject({ status: "failed", copies: [], staging: [] });
    expect((await f.prune(scan)).outcomes).toEqual([]);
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
    scan = await f.scan();
    expect(scan).toMatchObject({ status: "failed", copies: [] });
    expect(await f.entries()).toContain(stale.key);

    f.setPlans([]);
    f.failInventory();
    scan = await f.scan();
    expect(scan).toMatchObject({ status: "failed", copies: [] });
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
      const scan = await Effect.runPromise(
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
      expect(scan).toMatchObject({ copies: [], referenced: 1 });
    } finally {
      await f.dispose();
    }
  },
);

test("prune keeps an entry claimed again after confirmation", async () => {
  const f = await fixture();
  try {
    const stale = await f.publish("stale copy", 0o644);
    const scan = await f.scan();
    expect(scan.copies).toEqual([stale.key]);
    await publishPrivateCopy(f.root, {
      contents: new TextEncoder().encode("stale copy"),
      mode: 0o644,
    });
    const result = await f.prune(scan);
    expect(result.outcomes).toMatchObject([{ entry: stale.key, outcome: "kept" }]);
    expect(await f.entries()).toContain(stale.key);
  } finally {
    await f.dispose();
  }
});
