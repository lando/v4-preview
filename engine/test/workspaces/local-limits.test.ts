import { expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createConfigFingerprint } from "@lando/container-runtime/create-fingerprint";
import * as DataMoverLive from "@lando/data-mover/service";
import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, type ServicePlan, type WorkspaceClaim } from "@lando/sdk/schema";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as CacheService from "../../src/cache/service.ts";
import { resolveDesiredAppTargetReadOnlyAtRoot } from "../../src/landofile/app-resolution.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import { createAppWorktree } from "../../src/operations/app-worktree.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { layer as serviceReadinessLayer } from "../../src/operations/service-readiness.ts";
import { stopApp } from "../../src/operations/stop.ts";
import { WORKSPACE_LIMITS_PLAN_KEY, limitServices } from "../../src/planner/workspace-limits.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import { ScratchRegistry } from "../../src/scratch-app/registry.ts";
import { ScratchResourceScanner } from "../../src/scratch-app/scanner.ts";
import * as Scratch from "../../src/scratch-app/service.ts";
import { acquireScratchAppWithPlan } from "../../src/scratch-app/service.ts";
import { layer as userAppResolverLayer } from "../../src/services/user-app-resolver.ts";
import { hostProxyEligibleServices } from "../../src/subsystems/host-proxy/worker-service-plan.ts";
import { whereAmI } from "../../src/workspaces/local/project.ts";
import { WaitSleep } from "../../src/workspaces/local/wait.ts";
import {
  HostHeadroom,
  dryRunLocalCreateWorkspace,
  localWorkspaceBudget,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
} from "../../src/workspaces/local.ts";
import { type LocalFixture, type LocalFixtureOptions, withLocalFixture } from "./local-adapters-fixture.ts";

// Each test sets up a real Git project, plans it, and creates a workspace.
setDefaultTimeout(30_000);

const MiB = 1024 ** 2;
const asked = { cpus: 1, memoryBytes: 512 * MiB };
const limited = { limits: { cpus: 1, memory: 512 * MiB } };
const web = "  web:\n    type: lando\n    image: alpine:3\n    home: false\n";
const approvals = Layer.mergeAll(
  projectApprovalLayer(),
  projectTypeScriptApprovalLayer(),
  HostHeadroom.layerWith(
    Effect.succeed({
      detectedCpus: 8,
      detectedMemoryBytes: 32 * 1024 * MiB,
      availableMemoryBytes: 16 * 1024 * MiB,
    }),
  ),
);
const scratchLayer = Scratch.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DataMoverLive.layerWithPrivateFileAccess,
      ScratchRegistry.layer,
      ScratchResourceScanner.layer,
      Layer.succeed(
        Scratch.ScratchInitAppPort,
        Scratch.ScratchInitAppPort.of({ initApp: () => Promise.reject(new Error("No recipe is used.")) }),
      ),
    ),
  ),
);
/** Without the workspace's record, this provider lets containers run Lando on the host. */
const hostProxy = { containerTargets: [{ os: "linux", arch: "x64" }] } as const;

const hostProxyAndLimits = {
  capabilities: { hostProxy, composeKnobs: { supported: ["deploy.resources"] } },
} as const;

const plan = (fixture: LocalFixture, root: string): Promise<AppPlan> =>
  Effect.runPromise(
    fixture.provide(
      resolveDesiredAppTargetReadOnlyAtRoot(AbsolutePath.make(root), "available", "create").pipe(
        Effect.map((target) => target.plan),
        Effect.provide(approvals),
      ),
    ),
  );

type Running = {
  readonly claim: WorkspaceClaim | undefined;
  readonly folder: string;
  readonly started: AppPlan;
};
const withWorkspace = (
  options: LocalFixtureOptions & {
    readonly flags?: { readonly cpus?: number; readonly memoryBytes?: number };
    readonly beforeCreate?: (fixture: LocalFixture) => Promise<void>;
  },
  check: (fixture: LocalFixture, workspace: Running) => Promise<void>,
) =>
  withLocalFixture({ services: web, routes: false, ...options }, async (fixture) => {
    await options.beforeCreate?.(fixture);
    const { receipt } = await Effect.runPromise(
      fixture.provide(
        Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces).pipe(
          Effect.flatMap((workspaces) =>
            workspaces.create({ name: fixture.workspaceName, ...(options.flags ?? asked) }),
          ),
          Effect.provide(approvals),
        ),
      ),
    );
    const folder = receipt.workspace?.directory;
    const started = fixture.appliedPlans.find(({ root }) => root === folder);
    if (folder === undefined || started === undefined) throw new Error("Expected a running workspace.");
    await check(fixture, { claim: receipt.workspace?.claim, folder, started });
  });

const resources = ({ extensions }: ServicePlan) =>
  (extensions.compose as { deploy?: { resources?: unknown } } | undefined)?.deploy?.resources;
const allResources = ({ services }: AppPlan) =>
  Object.fromEntries(Object.entries(services).map(([name, service]) => [name, resources(service)]));
const withoutTimes = ({ services }: AppPlan) =>
  Object.values(services).map(({ metadata: _metadata, ...service }) => service);
const fingerprints = (app: AppPlan) =>
  Object.values(app.services).map((service) =>
    Result.getOrThrow(createConfigFingerprint(app, service, { service: service.name })),
  );

const deploy = (limits: string, rest = "") =>
  `    deploy:\n      resources:\n        limits:\n${limits
    .split(", ")
    .map((line) => `          ${line}\n`)
    .join("")}${rest}`;

test("limits reach every container, and never raise what the Landofile sets", () =>
  withWorkspace(
    {
      services: [
        `${web}    schedule:\n      - name: tick\n        every: "@hourly"\n        run: "true"\n`,
        "  worker:\n    from: web\n    command: sleep 1\n",
        `${web.replace("web:", "prepared:")}    build:\n      prepare:\n        - "true"\n`,
        `${web.replace("web:", "larger:")}${deploy(
          "cpus: 2, memory: 768M, pids: 100",
          "        reservations:\n          memory: 600M\n",
        )}`,
        `${web.replace("web:", "smaller:")}${deploy(
          "cpus: 0.5, memory: 128M",
          "        reservations:\n          memory: 64M\n",
        )}`,
        `${web.replace("web:", "unlimited:")}${deploy("cpus: 0, memory: 0")}`,
        `${web.replace("web:", "rounded:")}${deploy("cpus: 0.0000000001, memory: 128M")}`,
        `${web.replace("web:", "quoted:")}${deploy('cpus: "0.5", memory: "768M"')}`,
      ].join(""),
    },
    async (fixture, { claim, folder, started }) => {
      expect(claim).toEqual({ ...asked, limits: asked, enforcement: "per-container" });
      expect(allResources(started)).toEqual({
        web: limited,
        "web-schedule": limited,
        prepared: limited,
        "prepared-prepare": limited,
        worker: limited,
        larger: {
          limits: { cpus: 1, memory: 512 * MiB, pids: 100 },
          reservations: { memory: 512 * MiB },
        },
        smaller: { limits: { cpus: 0.5, memory: 128 * MiB }, reservations: { memory: 64 * MiB } },
        unlimited: limited,
        rounded: { limits: { cpus: 1, memory: 128 * MiB } },
        quoted: { limits: { cpus: "0.5", memory: 512 * MiB } },
      });

      // What `lando start`, `restart`, `rebuild`, `info` and a preview plan in the folder.
      const again = await plan(fixture, folder);
      expect(withoutTimes(again)).toEqual(withoutTimes(started));
      expect(fingerprints(again)).toEqual(fingerprints(started));
      const project = await plan(fixture, fixture.projectRoot);
      expect(allResources(project)).toMatchObject({ web: undefined, larger: { limits: { cpus: 2 } } });
    },
  ));

test("lowering reserved memory keeps the reserved devices", () => {
  const devices = [{ capabilities: ["gpu"] }];
  const resources = { limits: { memory: 1024 * MiB }, reservations: { memory: 768 * MiB, devices } };
  const app = { services: { web: { extensions: { compose: { deploy: { resources } } } } } };
  const capabilities = {
    ...makeTestRuntimeProvider().capabilities,
    composeKnobs: { supported: ["deploy.resources"] },
  } as const;
  expect(limitServices(app, asked, capabilities).services.web).toEqual({
    extensions: {
      compose: { deploy: { resources: { ...limited, reservations: { memory: 512 * MiB, devices } } } },
    },
  });
});

test.each([
  ["only memory", { memoryBytes: 512 * MiB }, { limits: { memory: 512 * MiB } }],
  ["only CPUs", { cpus: 0.5 }, { limits: { cpus: 0.5 } }],
] as const)("a request for %s limits nothing else", (_, flags, expected) =>
  withWorkspace({ flags }, async (_fixture, { claim, started }) => {
    expect(claim).toMatchObject({ limits: flags, enforcement: "per-container" });
    expect(allResources(started)).toEqual({ web: expected });
  }),
);

test("without flags nothing is limited, and the claim is only accounting", () =>
  withWorkspace({ flags: {} }, async (_fixture, { claim, started }) => {
    expect(claim).toEqual({
      cpus: 2,
      memoryBytes: 4096 * MiB,
      enforcement: "advisory",
      enforcementReason: "not-applied",
    });
    expect(allResources(started)).toEqual({ web: undefined });
  }));

test("a provider that can't limit containers starts the app, and the claim says so", () =>
  withWorkspace(
    { capabilities: { composeKnobs: { supported: [] } } },
    async (_fixture, { claim, started }) => {
      expect(claim).toEqual({
        ...asked,
        limits: asked,
        enforcement: "advisory",
        enforcementReason: "provider-unsupported",
        provider: "test",
      });
      expect(allResources(started)).toEqual({ web: undefined });
    },
  ));

test.each([
  ["a rewritten override", (folder: string) => writeFile(join(folder, ".lando.local.yml"), "name: free\n")],
  ["no override", (folder: string) => rm(join(folder, ".lando.local.yml"))],
  ["no Git directory", (folder: string) => rm(join(folder, ".git"), { recursive: true })],
] as const)("a container can't shed the restrictions with %s", (_, change) =>
  withWorkspace(
    { capabilities: { hostProxy, composeKnobs: { supported: ["deploy.resources"] } } },
    async (fixture, { folder }) => {
      await change(folder);
      const inFolder = await plan(fixture, folder);
      expect(allResources(inFolder)).toEqual({ web: limited });
      expect(hostProxyEligibleServices(inFolder)).toEqual([]);
      const project = await plan(fixture, fixture.projectRoot);
      expect(hostProxyEligibleServices(project)).toHaveLength(1);
    },
  ),
);

test("limits hold when the folder for workspaces links elsewhere", () =>
  withWorkspace(
    {
      beforeCreate: async ({ parent, projectRoot }) => {
        await mkdir(join(parent, "elsewhere"));
        await symlink(join(parent, "elsewhere"), `${projectRoot}.workspaces`, "junction");
      },
    },
    async (fixture, { folder }) => {
      expect(folder).toStartWith(join(fixture.parent, "elsewhere"));
      expect(allResources(await plan(fixture, folder))).toEqual({ web: limited });
    },
  ));

test("another folder at the workspace's path, and a copy elsewhere, are ordinary projects", () =>
  withWorkspace({}, async (fixture, { folder }) => {
    const copy = join(fixture.parent, "copy");
    await cp(folder, copy, { recursive: true });
    expect(allResources(await plan(fixture, copy))).toEqual({ web: undefined });
    await rename(folder, `${folder}-moved`);
    await rename(copy, folder);
    expect(allResources(await plan(fixture, folder))).toEqual({ web: undefined });
  }));

test("a damaged workspace ledger changes nothing for an ordinary project", () =>
  withWorkspace({}, async (fixture) => {
    const before = await plan(fixture, fixture.projectRoot);
    await writeFile(fixture.targetPath, "{");
    expect(withoutTimes(await plan(fixture, fixture.projectRoot))).toEqual(withoutTimes(before));
  }));

test.each([
  ["damaged", "decode", () => "{"],
  [
    "from a newer Lando",
    "newer-version",
    (text: string) => text.replace(/"version":\s*1\b/u, '"version":99'),
  ],
] as const)("an app in a workspace is refused while the ledger is %s", (_, reason, damage) =>
  withWorkspace({}, async (fixture, { folder }) => {
    const sub = join(folder, "sub");
    await mkdir(sub);
    await writeFile(join(sub, ".lando.yml"), `name: below\nservices:\n${web}`);
    await writeFile(fixture.targetPath, damage(await readFile(fixture.targetPath, "utf8")));
    const before = fixture.appliedPlans.length;
    const command = await Effect.runPromise(
      fixture.provide(
        openLocalWorkspaceReads(fixture.projectRoot).pipe(
          Effect.flatMap((reads) => reads.list),
          Effect.provide(approvals),
          Effect.flip,
        ),
      ),
    );
    expect(command).toMatchObject({ _tag: "StateStoreError", reason, path: fixture.targetPath });
    for (const root of [folder, sub]) {
      const refused = await plan(fixture, root).catch((error: unknown) => error);
      expect(refused).toMatchObject({
        _tag: "StateStoreError",
        reason,
        path: fixture.targetPath,
        remediation: (command as StateStoreError).remediation,
      });
    }
    await expect(fork(fixture, folder, { isolate: "full" })).rejects.toMatchObject({
      _tag: "ScratchAppError",
      cause: { _tag: "StateStoreError", reason },
    });
    expect(fixture.appliedPlans).toHaveLength(before);
  }),
);

test("a missing ledger, or one without the folder, leaves an ordinary project", () =>
  withWorkspace({}, async (fixture, { folder }) => {
    const ordinary = `${folder.slice(0, -8)}0123abcd`;
    await cp(folder, ordinary, { recursive: true });
    expect(allResources(await plan(fixture, ordinary))).toEqual({ web: undefined });
    await rm(fixture.targetPath);
    expect(allResources(await plan(fixture, folder))).toEqual({ web: undefined });
  }));

test("a cached plan is never read for other limits", () =>
  withWorkspace({}, async (fixture, { folder }) => {
    const cached = () =>
      Effect.runPromise(
        fixture.provide(
          resolveDesiredAppTargetReadOnlyAtRoot(AbsolutePath.make(folder), "available", "create").pipe(
            Effect.map((target) => allResources(target.plan)),
            Effect.provide(approvals),
            Effect.provide(CacheService.layer),
          ),
        ),
      );
    const ledger = await readFile(fixture.targetPath, "utf8");
    expect(await cached()).toEqual({ web: limited });
    await rm(fixture.targetPath);
    expect(await cached()).toEqual({ web: undefined });
    await writeFile(fixture.targetPath, ledger);
    expect(await cached()).toEqual({ web: limited });
  }));

test("status says what the running containers got, whoever started them", () =>
  withWorkspace({}, async (fixture, { folder, started }) => {
    const claim = async () => {
      const status = await Effect.runPromise(
        fixture.provide(
          openLocalWorkspaceReads(fixture.projectRoot).pipe(
            Effect.flatMap((reads) => reads.status(fixture.workspaceName)),
            Effect.provide(approvals),
          ),
        ),
      );
      return status.workspace?.claim;
    };
    expect(await claim()).toMatchObject({ limits: asked, enforcement: "per-container" });

    const index = fixture.appliedPlans.findIndex(({ root }) => root === folder);
    fixture.appliedPlans[index] = {
      ...started,
      extensions: { ...started.extensions, [WORKSPACE_LIMITS_PLAN_KEY]: { limits: asked, applied: false } },
    };
    expect(await claim()).toMatchObject({
      limits: asked,
      enforcement: "advisory",
      enforcementReason: "provider-unsupported",
      provider: "test",
    });
  }));

test.each([
  ["nothing", {}, { cpus: 2, memoryBytes: 4096 * MiB }],
  ["only CPUs", { cpus: 1 }, { cpus: 1, memoryBytes: 4096 * MiB }],
] as const)(
  "a workspace for which an earlier version limited the whole reservation, asked for %s, keeps those limits",
  (_, flags, reserved) =>
    withWorkspace({ flags }, async (fixture, { folder, started }) => {
      const stored = { ...reserved, enforcement: "per-container" } as const;
      for (const path of [fixture.targetPath, join(dirname(fixture.targetPath), "client.json")])
        await writeFile(
          path,
          JSON.stringify(JSON.parse(await readFile(path, "utf8")), (key, value) =>
            key === "claim"
              ? stored
              : key === "activation"
                ? { ...value, enforcement: "per-container" }
                : value,
          ),
        );
      const index = fixture.appliedPlans.findIndex(({ root }) => root === folder);
      const { [WORKSPACE_LIMITS_PLAN_KEY]: _unrecorded, ...extensions } = started.extensions;
      fixture.appliedPlans[index] = { ...started, extensions };
      const claim = async () => {
        const reads = openLocalWorkspaceReads(fixture.projectRoot);
        const [status, list] = await Effect.runPromise(
          fixture.provide(
            Effect.all([
              Effect.flatMap(reads, (workspaces) => workspaces.status(fixture.workspaceName)),
              Effect.flatMap(reads, (workspaces) => workspaces.list),
            ]).pipe(Effect.provide(approvals)),
          ),
        );
        expect(list.workspaces.map((row) => row.claim)).toEqual([status.workspace?.claim]);
        return status.workspace?.claim;
      };
      expect(await claim()).toEqual(stored);
      expect(allResources(await plan(fixture, folder))).toEqual({
        web: { limits: { cpus: reserved.cpus, memory: reserved.memoryBytes } },
      });

      await Effect.runPromise(
        fixture.provide(
          Effect.gen(function* () {
            const workspaces = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
            yield* workspaces.stop({ workspace: fixture.workspaceName });
            yield* workspaces.start({ workspace: fixture.workspaceName });
          }).pipe(Effect.provide(approvals)),
        ),
      );
      expect(await claim()).toEqual({ ...stored, limits: reserved });
    }),
);

test("lint judges a workspace's folder as a start there does", () =>
  withWorkspace(hostProxyAndLimits, async (fixture, { folder }) => {
    // Only an app that can run Lando on the host has a `lando` command that this mount would replace.
    const mounted = `${web}    mounts:\n      - type: bind\n        source: ./tool\n        target: /usr/local/bin/lando\n`;
    const lint = (root: string) =>
      Effect.runPromise(fixture.provide(appConfigLint({ cwd: root }).pipe(Effect.provide(approvals))));
    const errors = async (root: string) =>
      (await lint(root)).violations.filter(({ severity }) => severity === "error");
    for (const root of [folder, fixture.projectRoot]) {
      await writeFile(join(root, "tool"), "");
      await writeFile(join(root, ".lando.yml"), `name: shop\nservices:\n${mounted}`);
    }
    expect(await errors(folder)).toEqual([]);
    await plan(fixture, folder);
    expect(await errors(fixture.projectRoot)).not.toEqual([]);
    await expect(plan(fixture, fixture.projectRoot)).rejects.toMatchObject({
      _tag: "LandofileValidationError",
    });

    await writeFile(fixture.targetPath, "{");
    await writeFile(join(folder, ".lando.yml"), `name: shop\nservices:\n${web}`);
    const refused = await plan(fixture, folder).catch((error: unknown) => error as StateStoreError);
    expect(refused).toMatchObject({ _tag: "StateStoreError" });
    expect(await errors(folder)).toMatchObject([{ message: (refused as StateStoreError).message }]);
  }));

const withheld = { supported: [] } as const;
const supported = { supported: ["deploy.resources"] } as const;
test.each([
  ["turns out to limit containers", withheld, supported, limited, "per-container"],
  ["turns out not to", supported, withheld, undefined, "advisory"],
] as const)(
  "an idle runtime that %s is launched before its limits are decided",
  (_, idle, running, expected, enforcement) =>
    withWorkspace(
      { capabilities: { composeKnobs: idle }, launchedCapabilities: { composeKnobs: running } },
      async (_fixture, { claim, started }) => {
        expect(claim).toMatchObject({ limits: asked, enforcement });
        expect(allResources(started)).toEqual({ web: expected });
      },
    ),
);

test.each([
  ["both", asked],
  ["only CPUs", { cpus: 0.5 }],
  ["only memory", { memoryBytes: 512 * MiB }],
  ["nothing", {}],
] as const)("a dry run reports the claim that a create naming %s is admitted with", async (_, flags) => {
  let admitted: string | undefined;
  let requested: unknown;
  let ledger = "";
  await withWorkspace(
    {
      flags,
      beforeCreate: async (fixture) => {
        ledger = fixture.targetPath;
        const { candidates } = await Effect.runPromise(
          fixture.provide(
            dryRunLocalCreateWorkspace(fixture.projectRoot, { name: fixture.workspaceName, ...flags }).pipe(
              Effect.provide(approvals),
            ),
          ),
        );
        const [candidate] = candidates;
        requested = candidate !== undefined && "requested" in candidate ? candidate.requested : undefined;
      },
      // The app is about to start, so the ledger still holds what admission wrote.
      onApply: (phase) =>
        Effect.promise(async () => {
          if (phase === "before") admitted = await readFile(ledger, "utf8");
        }),
    },
    async (_fixture, { claim }) => {
      expect(requested).toMatchObject({ ...flags, enforcement: "pending" });
      if (admitted === undefined || claim === undefined) throw new Error("Expected an admitted claim.");
      expect(JSON.parse(admitted)).toMatchObject({ data: { workspaces: [{ claim: requested }] } });
      expect(claim.limits).toEqual(Object.keys(flags).length === 0 ? undefined : flags);
    },
  );
});

test("a default claim is reserved in the budget and the list, and limits nothing there", () =>
  withWorkspace({ flags: {} }, async (fixture) => {
    const [budget, list] = await Effect.runPromise(
      fixture.provide(
        Effect.all([
          localWorkspaceBudget(),
          openLocalWorkspaceReads(fixture.projectRoot).pipe(Effect.flatMap((reads) => reads.list)),
        ]).pipe(Effect.provide(approvals)),
      ),
    );
    const reserved = { cpus: 2, memoryBytes: 4096 * MiB };
    expect(budget.claimed).toEqual(reserved);
    expect(list.workspaces.map(({ claim }) => claim)).toEqual([
      { ...reserved, enforcement: "advisory", enforcementReason: "not-applied" },
    ]);
  }));

test("a create that waited has the limits it asked for, and a new ttl keeps them", () =>
  withLocalFixture({ services: web, routes: false }, async (fixture) => {
    const { waited, renewed } = await Effect.runPromise(
      fixture.provide(
        Effect.gen(function* () {
          const workspaces = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
          yield* localWorkspaceBudget(asked);
          yield* workspaces.create({ name: "first", ...asked });
          const waited = yield* workspaces
            .create({ name: "second", ...asked, waitMs: 60_000 })
            .pipe(
              Effect.provideService(WaitSleep, () =>
                workspaces
                  .stop({ workspace: "first" })
                  .pipe(Effect.orDie, Effect.asVoid, Effect.provide(approvals), fixture.provide),
              ),
            );
          const renewed = yield* workspaces.start({ workspace: "second", ttlMs: 3_600_000 });
          return { waited, renewed };
        }).pipe(Effect.provide(approvals)),
      ),
    );
    const claim = { ...asked, limits: asked, enforcement: "per-container" } as const;
    expect(waited.receipt.workspace?.claim).toEqual(claim);
    expect(renewed.receipt.workspace).toMatchObject({ claim, expired: false });
    expect(renewed.receipt.workspace?.expiresAt).toBeDefined();
    const plans = fixture.appliedPlans.filter(({ root }) => root === renewed.receipt.workspace?.directory);
    expect(plans.map(allResources)).toEqual([{ web: limited }]);
  }));

const fork = (
  fixture: LocalFixture,
  cwd: string,
  input: { readonly isolate: "full" | "baked" | "cwd"; readonly source?: string },
) =>
  Effect.runPromise(
    fixture.provide(
      withDiscoveryCwd(
        cwd,
        Effect.scoped(
          acquireScratchAppWithPlan({
            source: { kind: "fork", ...(input.source === undefined ? {} : { path: input.source }) },
            detached: true,
            isolate: input.isolate,
          }),
        ),
      ).pipe(Effect.provide(scratchLayer), Effect.provide(approvals)),
    ),
  );

test("an app that a container adds below the workspace's folder has the restrictions too", () =>
  withWorkspace(hostProxyAndLimits, async (fixture, { folder }) => {
    // The second name ends like a workspace's, which must not hide the workspace above it.
    for (const sub of ["sub", "sub-0123abcd/deeper"]) {
      const inFolder = join(folder, sub);
      await mkdir(inFolder, { recursive: true });
      await writeFile(join(inFolder, ".lando.yml"), `name: below\nservices:\n${web}`);
      const below = await plan(fixture, inFolder);
      expect(below.root).toBe(AbsolutePath.make(inFolder));
      expect(allResources(below)).toEqual({ web: limited });
      expect(hostProxyEligibleServices(below)).toEqual([]);
    }
    const beside = join(folder, "..", "beside-0123abcd");
    await mkdir(beside);
    await writeFile(join(beside, ".lando.yml"), `name: beside\nservices:\n${web}`);
    const ordinary = await plan(fixture, beside);
    expect(allResources(ordinary)).toEqual({ web: undefined });
    expect(hostProxyEligibleServices(ordinary)).toHaveLength(1);
  }));

test.each([
  ["full", "in the workspace"],
  ["baked", "in the workspace"],
  ["cwd", "in the workspace"],
  ["full", "with --source"],
  ["baked", "with --source"],
] as const)("a %s scratch fork made %s keeps the restrictions", (isolate, from) =>
  withWorkspace(hostProxyAndLimits, async (fixture, { folder }) => {
    const before = fixture.appliedPlans.length;
    const { plan: saved, handle } = await (from === "with --source"
      ? fork(fixture, fixture.projectRoot, { isolate, source: folder })
      : fork(fixture, folder, { isolate }));
    const applied = fixture.appliedPlans.slice(before).find(({ id }) => id === handle.id);
    if (applied === undefined) throw new Error("Expected a started fork.");
    // Later commands for the scratch app run from the saved plan or the applied one.
    for (const forked of [saved, applied]) {
      expect(allResources(forked)).toEqual({ web: limited });
      expect(hostProxyEligibleServices(forked)).toEqual([]);
    }
    const ordinary = await fork(fixture, fixture.projectRoot, { isolate });
    expect(allResources(ordinary.plan)).toEqual({ web: undefined });
    expect(hostProxyEligibleServices(ordinary.plan)).toHaveLength(1);
  }),
);

const inCwd = <A, E, R>(fixture: LocalFixture, cwd: string, effect: Effect.Effect<A, E, R>) =>
  fixture.provide(
    withDiscoveryCwd(cwd, Effect.scoped(Effect.result(effect))).pipe(
      Effect.provide(Layer.mergeAll(approvals, userAppResolverLayer, serviceReadinessLayer)),
    ),
  );

test("the ordinary stop and destroy still work in a workspace while the ledger is damaged", () =>
  withWorkspace({}, async (fixture, { folder }) => {
    await writeFile(fixture.targetPath, "{");
    const stopped = await Effect.runPromise(inCwd(fixture, folder, stopApp()));
    expect(Result.getOrThrow(stopped)).toBeDefined();
    const destroyed = await Effect.runPromise(inCwd(fixture, folder, destroyApp({ yes: true })));
    expect(Result.getOrThrow(destroyed)).toBeDefined();
    expect(fixture.appliedPlans.filter(({ root }) => root === folder)).toEqual([]);
  }));

test("a worktree is refused in a workspace before Git changes, and names the command that works", () =>
  withWorkspace({}, async (fixture, { folder }) => {
    const sub = join(folder, "sub");
    await mkdir(sub);
    const git = () =>
      Promise.all([folder, fixture.projectRoot].map((root) => fixture.git(root, "worktree", "list")));
    const before = await git();
    for (const cwd of [folder, sub]) {
      const refused = await Effect.runPromise(
        inCwd(fixture, cwd, createAppWorktree({ name: "Next Try", branch: "next" })),
      );
      expect(Result.getFailure(refused)).toMatchObject({
        value: {
          _tag: "AppWorktreeError",
          reason: "in-workspace",
          path: folder,
          remediation: `In ${fixture.projectRoot}, run \`lando workspace:create next-try\`.`,
        },
      });
    }
    expect(await git()).toEqual(before);
    const created = await Effect.runPromise(
      inCwd(fixture, fixture.projectRoot, createAppWorktree({ name: "next" })),
    );
    expect(Result.getOrThrow(created)).toMatchObject({ path: join(fixture.parent, "shop-next") });
  }));
