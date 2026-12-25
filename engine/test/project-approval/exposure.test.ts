import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileFile } from "@lando/landofile/service";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ServiceConfig, ServiceName } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  FileSystem,
  GlobalAppService,
  InteractionService,
  PathsService,
  SecretStore,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  planWithCapabilities,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Redacted, Schema } from "effect";
import { renderGlobalDist } from "../../src/global-app/dist-content.ts";
import { makeGlobalAppServiceForRoot } from "../../src/global-app/service.ts";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { compileAuthoredMounts } from "../../src/planner/authored-mounts.ts";
import * as Registry from "../../src/plugins/registry.ts";
import {
  ProjectApprovalRootPin,
  ProjectApprovalWrites,
  ReserveProjectApprovalPrompt,
  type RootPin,
  pinProjectApprovalRoot,
} from "../../src/project-approval/authorize.ts";
import { projectEventApprovalLayer, requireProjectEvent } from "../../src/project-approval/events.ts";
import {
  admitProjectExposures,
  enrollTemplateProjectExposures,
  prepareTemplateProjectExposures,
  projectExposureApprovalLayer,
  recheckProjectExposure,
  rememberProjectExposure,
  rememberScratchInfrastructureMounts,
  requireProjectExposure,
} from "../../src/project-approval/exposure.ts";
import { rememberGeneratedGlobalDefaults } from "../../src/project-approval/global-defaults.ts";
import { rememberExplicitScratchCwd } from "../../src/project-approval/scratch-infrastructure.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { pinScratchForkRoot } from "../../src/scratch-app/fork-source.ts";
import * as ValueResolver from "../../src/services/environment-value-resolver.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { loadLandofileLayers } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import { type TemplateConsentScope, decideTemplateConsent } from "../../src/templates/consent-policy.ts";
import { session, unusedResolver } from "../lifecycle/activation-apply-support.ts";
import { withHarness } from "../lifecycle/service-certificates-support.ts";

test("global activation exempts exact generated defaults and refuses authored host access", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-global-exposure-")));
  try {
    const root = join(temp, "global");
    const outside = join(temp, "outside");
    await mkdir(root);
    await mkdir(outside);
    const dist = join(root, ".lando.dist.yml");
    const authored = join(root, ".lando.yml");
    const web = ServiceName.make("web");
    const config = Schema.decodeUnknownSync(ServiceConfig)({
      type: "compose",
      image: "alpine",
      cap_add: ["NET_BIND_SERVICE"],
      mounts: [{ type: "bind", source: outside, target: "/generated", readOnly: true }],
    });
    const defaults = {
      [web]: config,
      unused: Schema.decodeUnknownSync(ServiceConfig)({
        type: "compose",
        image: "alpine",
        readiness: { command: ["ready"] },
      }),
    };
    await Bun.write(dist, renderGlobalDist(defaults).replaceAll("\n", "\r\n"));
    const fs = Effect.runSync(FileSystem.pipe(Effect.provide(BunFileSystem.layer)));
    const global = makeGlobalAppServiceForRoot(Effect.succeed(AbsolutePath.make(root)), fs);
    const pin = await pinProjectApprovalRoot(root);
    const ambientPin = await pinProjectApprovalRoot(outside);

    await withHarness(async (harness) => {
      const calls: string[] = [];
      const mark = (stage: string) => Effect.sync(() => void calls.push(stage));
      const provider = await Effect.runPromise(
        prepareProvider({
          ...TestRuntimeProvider,
          apply: () => mark("apply").pipe(Effect.as({ changed: true })),
        }),
      );
      const store = makeTestStateStore().service;
      const load = loadLandofileLayers(root, authored).pipe(
        Effect.tap((landofile) =>
          Effect.sync(() => rememberGeneratedGlobalDefaults(landofile, dist, defaults, pin)),
        ),
        Effect.provideService(StateStore, store),
      );
      const planGlobal = () =>
        Effect.runPromise(
          Effect.result(
            load.pipe(
              Effect.flatMap((landofile) =>
                planWithCapabilities(
                  landofile,
                  {
                    ...TestRuntimeProvider.capabilities,
                    privilegedServices: true,
                    composeKnobs: { supported: ["cap_add", "privileged"] },
                  },
                  { kind: "global" },
                ),
              ),
              Effect.provide(
                Planner.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      BunFileSystem.layer,
                      Registry.layer,
                      Layer.succeed(PathsService, makeLandoPaths()),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      const activate = async (writable = false) => {
        const landofile = await Effect.runPromise(load);
        const service = landofile.document.services?.[web];
        if (service === undefined) throw new Error("Missing global fixture service");
        const mounts = compileAuthoredMounts(
          { appRoot: root, appSlug: "global", serviceName: web },
          service,
          service.storage,
        );
        if (mounts instanceof Error) throw mounts;
        const plan = makeAppPlanFixture({
          id: AppId.make("global"),
          root: AbsolutePath.make(root),
          services: {
            [web]: makeServicePlanFixture({
              name: web,
              mounts: mounts.mounts.map((mount) =>
                writable && mount.type === "bind" ? { ...mount, readOnly: false } : mount,
              ),
              extensions: { compose: { cap_add: service.cap_add, privileged: service.privileged } },
            }),
          },
        });
        rememberProjectExposure(plan, { landofile });
        const { certificates } = await Effect.runPromise(harness.run(plan));
        return Effect.runPromise(
          Effect.result(
            applyActivation({
              plan,
              certificates,
              provider,
              reconcile: false,
              environment: session,
              applyJournal: { recordIntent: mark("journal"), complete: mark("complete") },
            }).pipe(
              Effect.provide(projectExposureApprovalLayer()),
              Effect.provideService(StateStore, store),
              Effect.provideService(GlobalAppService, global),
              Effect.provideService(ProjectApprovalRootPin, ambientPin),
              Effect.provideService(EnvironmentValueResolver, unusedResolver),
              Effect.provideService(HostMountPoints, { prepare: () => mark("mount") }),
            ),
          ),
        );
      };

      expect(await planGlobal()).toMatchObject({ _tag: "Success" });
      expect((await activate())._tag).toBe("Success");
      expect(calls.splice(0)).toEqual(["mount", "journal", "apply", "complete"]);

      expect(await activate(true)).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "HostApprovalRequiredError",
          items: [expect.objectContaining({ kind: "bind-mount" })],
        },
      });
      expect(calls).toEqual([]);

      await Bun.write(authored, "services:\n  web:\n    privileged: true\n");
      expect(await planGlobal()).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "HostApprovalRequiredError" },
      });
      expect(await activate()).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "HostApprovalRequiredError",
          items: expect.arrayContaining([
            expect.objectContaining({ file: authored, path: ["services", web, "privileged"] }),
          ]),
        },
      });
      expect(calls).toEqual([]);

      await Effect.runPromise(
        load.pipe(Effect.flatMap(admitProjectExposures), Effect.provideService(StateStore, store)),
      );
      expect((await activate())._tag).toBe("Success");
      expect(calls.splice(0)).toEqual(["mount", "journal", "apply", "complete"]);

      await rm(authored);
      await Bun.write(dist, renderGlobalDist({ ...defaults, [web]: { ...config, privileged: true } }));
      expect(await activate()).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "HostApprovalRequiredError",
          items: expect.arrayContaining([
            expect.objectContaining({ file: dist, path: ["services", web, "privileged"] }),
          ]),
        },
      });
      expect(calls).toEqual([]);

      await rename(root, join(temp, "previous-root"));
      await mkdir(root);
      await Bun.write(dist, renderGlobalDist(defaults));
      expect(await activate()).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "HostApprovalRequiredError",
          items: [expect.objectContaining({ kind: "project-root" })],
        },
      });
      expect(calls).toEqual([]);
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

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

test.each([
  ["service", "    secrets:\n      - token\n    build:\n      prepare:\n        - 'true'\n"],
  ["build", "    build:\n      secrets:\n        - token\n      artifact:\n        - 'true'\n"],
] as const)(
  "a %s secret from outside the project needs review, and is read only from the reviewed file",
  async (kind, grant) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-approval-secret-")));
    const appRoot = join(temp, "project");
    const file = join(appRoot, ".lando.yml");
    const link = join(appRoot, "token.txt");
    try {
      await mkdir(appRoot);
      await Bun.write(join(temp, "reviewed"), "reviewed secret");
      await Bun.write(join(temp, "swapped"), "another secret");
      await Bun.write(link, "project secret");
      await Bun.write(
        file,
        `name: approval-secret\nsecrets:\n  token:\n    file: ./token.txt\nservices:\n  web:\n    type: lando\n    image: alpine:3.22\n${grant}`,
      );
      const store = makeTestStateStore().service;
      const web = ServiceName.make("web");
      const readApproved = Effect.scoped(
        Effect.gen(function* () {
          const landofile = yield* loadLandofileFile(file);
          const plan = yield* planWithCapabilities(landofile, {
            ...TestRuntimeProvider.capabilities,
            artifactBuild: true,
            buildSecrets: true,
          });
          rememberProjectExposure(plan, { landofile });
          yield* recheckProjectExposure(plan);
          const service = plan.services[web];
          if (service === undefined) return yield* Effect.die("missing service");
          const secrets = yield* (yield* EnvironmentValueResolver).openSession();
          const [secret] =
            kind === "build"
              ? yield* secrets.resolveBuildSecrets(plan, service)
              : yield* secrets.resolveSecretFiles(plan, service);
          return secret === undefined ? "" : new TextDecoder().decode(Redacted.value(secret.content));
        }),
      ).pipe(
        Effect.provide(projectExposureApprovalLayer()),
        Effect.provide(Planner.layer),
        Effect.provide(
          ValueResolver.layer.pipe(
            Layer.provide(Layer.succeed(RedactionService, makeRedactionService())),
            Layer.provide(
              Layer.succeed(SecretStore, {
                id: "test",
                get: () => Effect.die("unexpected secret lookup"),
                has: () => Effect.succeed(false),
                list: Effect.succeed([]),
              }),
            ),
          ),
        ),
        Effect.provide(
          Layer.mergeAll(Registry.layer, BunFileSystem.layer, Layer.succeed(PathsService, makeLandoPaths())),
        ),
        Effect.provideService(StateStore, store),
      );
      const needsReview = {
        _tag: "HostApprovalRequiredError",
        items: [{ kind: "secret-file", path: ["secrets", "token", "file"] }],
      };
      const approve = Effect.flatMap(loadLandofileFile(file), admitProjectExposures).pipe(
        Effect.provideService(StateStore, store),
      );

      expect(await Effect.runPromise(readApproved)).toBe("project secret");

      await rm(link);
      await symlink(join(temp, "reviewed"), link);
      expect(await Effect.runPromise(Effect.flip(readApproved))).toMatchObject(needsReview);
      await Effect.runPromise(approve);
      expect(await Effect.runPromise(readApproved)).toBe("reviewed secret");

      await rm(link);
      await symlink(join(temp, "swapped"), link);
      expect(await Effect.runPromise(Effect.flip(readApproved))).toMatchObject(needsReview);
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  },
);

test("unattended event and container security reviews deny without prompting or recording approval", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-unattended-exposures-")));
  const file = join(root, ".lando.yml");
  let prompts = 0;
  let writes = 0;
  try {
    await Bun.write(file, "name: unattended-exposure\nservices:\n  web:\n    type: lando\n");
    await Effect.runPromise(
      Effect.gen(function* () {
        const authorizeEvent = yield* requireProjectEvent;
        if (authorizeEvent === undefined) return yield* Effect.die("missing event approval policy");
        const eventRefusal = yield* Effect.flip(
          authorizeEvent({
            appRoot: root,
            file,
            event: "pre-start",
            index: 0,
            step: { cmd: ":", service: ":host" },
            sites: [],
          }),
        );
        expect(eventRefusal.items[0]?.kind).toBe("event-command");

        for (const [key, value] of [
          ["privileged", true],
          ["cap_add", ["NET_BIND_SERVICE"]],
          ["devices", ["/dev/inert-fixture:/dev/inert-fixture"]],
        ] as const) {
          const service = makeServicePlanFixture({ extensions: { compose: { [key]: value } } });
          const plan = makeAppPlanFixture({
            root: AbsolutePath.make(root),
            services: { [service.name]: service },
          });
          const refusal = yield* Effect.flip(recheckProjectExposure(plan));
          expect(refusal.items[0]).toMatchObject({
            kind: "container-security",
            path: ["services", "web", key],
          });
        }
      }).pipe(
        Effect.provide(projectEventApprovalLayer()),
        Effect.provide(projectExposureApprovalLayer()),
        Effect.provideService(StateStore, makeTestStateStore().service),
        Effect.provideService(ReserveProjectApprovalPrompt, () => false),
        Effect.provideService(ProjectApprovalWrites, () => writes++),
        Effect.provideService(InteractionService, {
          id: "test",
          isInteractive: Effect.succeed(true),
          prompt: () => Effect.die("unexpected prompt"),
          promptAll: () => Effect.die("unexpected prompt"),
          select: () => Effect.die("unexpected selection"),
          secret: () => Effect.die("unexpected secret prompt"),
          confirm: () =>
            Effect.sync(() => {
              prompts++;
              return false;
            }),
        }),
      ),
    );
    expect(prompts).toBe(0);
    expect(writes).toBe(0);
  } finally {
    await rm(root, { force: true, recursive: true });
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
      {
        kind: "container-security",
        file,
        path: ["services", "web", "privileged"],
        detail: "Give service web almost full control of this computer\n    privileged: true",
      },
    ]);
    await Effect.runPromise(verify(() => Effect.succeed(true)));
    await Effect.runPromise(verify());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test.each([
  [
    "the project is replaced",
    /project directory was moved, replaced/u,
    /run the command again/u,
    { onQuestion: "replace" },
  ],
  ["a link changes", /leads somewhere else/u, /run the command again/u, { onQuestion: "relink" }],
  ["a link leads nowhere", /can't tell where/u, /broken link/u, { link: "nowhere" }],
  ["a setting is invalid", /can't tell what/u, /plain value/u, { compose: { cap_add: 5 } }],
  ["the approval store cannot be opened", /saved approvals/u, /^Restore the file\.$/u, { store: "broken" }],
] as const)(
  "a check that fails because %s says so instead of asking for approval",
  async (_label, says, fix, given) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-failed-check-")));
    const root = join(temp, "project");
    const file = join(root, ".lando.yml");
    const link = join(temp, "current");
    try {
      for (const directory of [root, join(temp, "shared"), join(temp, "elsewhere")]) await mkdir(directory);
      await symlink(join(temp, "link" in given ? given.link : "shared"), link);
      await Bun.write(
        file,
        "name: failed-check\nservices:\n  web:\n    type: lando\n    mounts: ['../current:/shared']\n",
      );
      const landofile = await Effect.runPromise(loadLandofileFile(file));
      const service = makeServicePlanFixture({
        mounts: [
          {
            type: "bind",
            origin: "authored",
            source: link,
            target: PortablePath.make("/shared"),
            readOnly: false,
            realization: "passthrough",
          },
        ],
        extensions: "compose" in given ? { compose: given.compose } : {},
      });
      const plan = makeAppPlanFixture({
        root: AbsolutePath.make(root),
        services: { [service.name]: service },
      });
      rememberProjectExposure(plan, { landofile });
      const store = makeTestStateStore().service;
      const answer = () =>
        Effect.promise(async () => {
          if (!("onQuestion" in given)) return true;
          if (given.onQuestion === "relink") {
            await rm(link);
            await symlink(join(temp, "elsewhere"), link);
          } else {
            await rename(root, join(temp, "previous"));
            await symlink(join(temp, "elsewhere"), root);
          }
          return true;
        });
      const error = await Effect.runPromise(
        recheckProjectExposure(plan).pipe(
          Effect.provide(projectExposureApprovalLayer(undefined, answer)),
          Effect.provideService(
            StateStore,
            "store" in given
              ? {
                  ...store,
                  open: () =>
                    Effect.fail(
                      new StateStoreError({
                        reason: "decode",
                        operation: "open",
                        remediation: "Restore the file.",
                      }),
                    ),
                }
              : store,
          ),
          Effect.flip,
        ),
      );
      expect(error).toMatchObject({
        _tag: "HostApprovalRequiredError",
        appRoot: root,
        message: expect.stringMatching(says),
        remediation: expect.stringMatching(fix),
      });
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  },
);

test.each([
  [
    "the project directory is gone",
    /project directory was moved/u,
    /run the command again/u,
    { root: "gone" },
  ],
  [
    "a lookup finds no Landofile",
    /no longer has the Landofile/u,
    /run the command again/iu,
    { lookup: true },
  ],
  [
    "a lookup finds a Landofile without its sources",
    /no longer has the Landofile/u,
    /run the command again/iu,
    { lookup: true, landofile: "unsourced" },
  ],
  [
    "a lookup has no approval store",
    /cannot verify project approval/u,
    /runtime with project host approval/u,
    { lookup: true, landofile: "valid", store: "none" },
  ],
  [
    "the Landofile is invalid",
    /invalid.*Multiple Lando mounts claim \/shared/u,
    /Keep only one mounts/u,
    { landofile: "invalid" },
  ],
  [
    "a mount reaches the host",
    /could not confirm that you approved/u,
    /run the command again so that Lando reads the project/u,
    {},
  ],
] as const)("a recheck refused because %s says so", async (_label, says, fix, given) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-recheck-refused-")));
  const root = join(temp, "project");
  const file = join(root, ".lando.yml");
  try {
    for (const directory of [root, join(temp, "shared")]) await mkdir(directory);
    const mount = "      - '../shared:/shared'\n";
    const invalid = "landofile" in given && given.landofile === "invalid";
    await Bun.write(
      file,
      `name: recheck-refused\nservices:\n  web:\n    type: lando\n    mounts:\n${mount}${invalid ? mount : ""}`,
    );
    const service = makeServicePlanFixture({
      // A job's mounts are compared with those the Landofile gives the service it copies.
      name: ServiceName.make("web-job"),
      provenance: { derivedFrom: "web" },
      mounts: [
        {
          type: "bind",
          origin: "authored",
          source: join(temp, "shared"),
          target: PortablePath.make("/shared"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    });
    const plan = makeAppPlanFixture({
      root: AbsolutePath.make(root),
      services: { [service.name]: service },
    });
    if ("landofile" in given) {
      const landofile = await Effect.runPromise(loadLandofileFile(file));
      rememberProjectExposure(plan, {
        landofile: given.landofile === "unsourced" ? { ...landofile, provenance: undefined } : landofile,
      });
    }
    if ("root" in given) await rm(root, { recursive: true });
    const store = makeTestStateStore().service;
    const recheck = recheckProjectExposure(plan, "lookup" in given ? "lookup-only" : undefined);
    const error = await Effect.runPromise(
      Effect.flip(
        "store" in given
          ? recheck
          : recheck.pipe(
              Effect.provide(projectExposureApprovalLayer()),
              Effect.provideService(StateStore, store),
            ),
      ),
    );
    expect(error).toMatchObject({
      _tag: "HostApprovalRequiredError",
      appRoot: root,
      message: expect.stringMatching(says),
      remediation: expect.stringMatching(fix),
    });
  } finally {
    await rm(temp, { force: true, recursive: true });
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

test("template enrollment requires an exact affirmative decision and durable declarative bytes under the root lock", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-template-exposure-")));
  try {
    const root = join(temp, "project");
    const file = join(root, ".lando.yml");
    const yaml = "name: reviewed-exposure\nservices:\n  web:\n    type: lando\n    privileged: true\n";
    await mkdir(root);
    await Bun.write(file, yaml);
    const landofile = await Effect.runPromise(loadLandofileFile(file));
    const service = makeServicePlanFixture({ extensions: { compose: { privileged: true } } });
    const plan = makeAppPlanFixture({ root: AbsolutePath.make(root), services: { [service.name]: service } });
    rememberProjectExposure(plan, { landofile });
    const store = makeTestStateStore().service;
    const rootPin = await pinProjectApprovalRoot(root);
    const prepare = (pin: RootPin) =>
      prepareTemplateProjectExposures({
        projectRoot: root,
        rootPin: pin,
        projectedLandofile: landofile,
        actionFingerprint: "normalized-template-actions",
        expectedFinalFiles: [{ path: ".lando.yml", digest: sha256Hex(yaml) }],
      });
    let fakeCalls = 0;
    const lookalike = Object.freeze({
      root,
      verify: () => {
        fakeCalls++;
        return true;
      },
    }) as unknown as RootPin;
    expect((await Effect.runPromise(Effect.flip(prepare(lookalike))))._tag).toBe("HostApprovalRequiredError");
    expect(fakeCalls).toBe(0);
    expect((await Effect.runPromise(Effect.flip(prepare(await pinProjectApprovalRoot(temp)))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    const review = await Effect.runPromise(prepare(rootPin));
    const scope: TemplateConsentScope = {
      source: { provenance: ["remote"], locator: "synthetic", runnableDigest: "reviewed-template" },
      target: { canonicalDestination: root, mode: "new", occupancy: "missing-or-empty" },
      authority: { kind: "resolved", fingerprint: review.fingerprint },
      actions: { steps: [{ kind: "lando" }], environments: [], hostExposures: review.hostExposures },
    };
    const prompt = decideTemplateConsent(scope, { canPrompt: true });
    if (prompt.kind !== "prompt") throw new Error("Expected a scope-bound template consent prompt");
    const affirmative = decideTemplateConsent(scope, {
      request: { kind: "review", binding: prompt.binding, accepted: true, remember: true },
    });
    const incomplete = { ...scope, actions: { ...scope.actions, hostExposures: ["another exposure"] } };
    expect(
      decideTemplateConsent(incomplete, {
        request: { kind: "review", binding: prompt.binding, accepted: true, remember: true },
      }),
    ).toMatchObject({ kind: "deny", reason: "review-changed" });
    const paths = makeLandoPaths({ userDataRoot: join(temp, "private") });
    const enroll = (consent = affirmative, currentScope = scope) =>
      enrollTemplateProjectExposures({
        review,
        consent,
        scope: currentScope,
        committedLandofile: landofile,
      }).pipe(Effect.provideService(StateStore, store));
    const receive = recheckProjectExposure(plan, "lookup-only").pipe(
      Effect.provideService(StateStore, store),
    );
    const underLock = <A, E>(effect: Effect.Effect<A, E>) =>
      withAppMutationLock({ id: "template-run", kind: "user", root }, effect).pipe(
        Effect.provideService(PathsService, paths),
        Effect.provide(PrivateFileAccessService.layer),
      );

    expect((await Effect.runPromise(Effect.flip(enroll())))._tag).toBe("HostApprovalRequiredError");
    const wrongDisplay = decideTemplateConsent(incomplete, { request: { kind: "trust" } });
    expect((await Effect.runPromise(Effect.flip(underLock(enroll(wrongDisplay, incomplete)))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    expect((await Effect.runPromise(Effect.flip(underLock(enroll({ ...affirmative })))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    await Bun.write(file, `# changed after approval\n${yaml}`);
    expect((await Effect.runPromise(Effect.flip(underLock(enroll()))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    expect((await Effect.runPromise(Effect.flip(receive)))._tag).toBe("HostApprovalRequiredError");
    await Bun.write(file, yaml);
    const original = join(temp, "original");
    await rename(root, original);
    await mkdir(root);
    await Bun.write(file, yaml);
    expect((await Effect.runPromise(Effect.flip(underLock(enroll()))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    expect((await Effect.runPromise(Effect.flip(receive)))._tag).toBe("HostApprovalRequiredError");
    await rm(root, { recursive: true });
    await rename(original, root);
    await Effect.runPromise(underLock(enroll()));
    await Effect.runPromise(receive);
    await withHarness(async (harness) => {
      const { certificates } = await Effect.runPromise(harness.run(plan));
      const calls: string[] = [];
      const mark = (stage: string) => Effect.sync(() => void calls.push(stage));
      const provider = await Effect.runPromise(
        prepareProvider({
          ...TestRuntimeProvider,
          apply: () => mark("apply").pipe(Effect.as({ changed: true })),
        }),
      );
      await Effect.runPromise(
        underLock(
          receive.pipe(
            Effect.andThen(
              applyActivation({
                plan,
                certificates,
                provider,
                reconcile: false,
                environment: session,
                applyJournal: { recordIntent: mark("intent"), complete: mark("complete") },
              }).pipe(
                Effect.provide(
                  projectExposureApprovalLayer(undefined, () => Effect.die("Unexpected second consent")),
                ),
                Effect.provideService(StateStore, store),
                Effect.provideService(EnvironmentValueResolver, unusedResolver),
                Effect.provideService(HostMountPoints, { prepare: () => mark("mount") }),
              ),
            ),
          ),
        ),
      );
      expect(calls).toEqual(["mount", "intent", "apply", "complete"]);
    });
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test.each([
  ["a service secret", "    secrets: [token]\n"],
  ["a build secret", "    build:\n      artifact: 'true'\n      secrets: [token]\n"],
])(
  "template consent shows and approves the outside file of %s, so a start does not ask again",
  async (_label, grant) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-template-secret-")));
    try {
      const root = join(temp, "project");
      const file = join(root, ".lando.yml");
      const outside = join(temp, "token");
      const yaml = `name: reviewed-secret\nsecrets:\n  token:\n    file: ${outside}\nservices:\n  web:\n    type: lando\n${grant}`;
      await mkdir(root);
      await Bun.write(file, yaml);
      await Bun.write(outside, "value");
      const landofile = await Effect.runPromise(loadLandofileFile(file));
      const store = makeTestStateStore().service;
      const review = await Effect.runPromise(
        prepareTemplateProjectExposures({
          projectRoot: root,
          rootPin: await pinProjectApprovalRoot(root),
          projectedLandofile: landofile,
          actionFingerprint: "normalized-template-actions",
          expectedFinalFiles: [{ path: ".lando.yml", digest: sha256Hex(yaml) }],
        }),
      );
      expect(review.hostExposures).toEqual([
        [
          `  Let service web read ${outside}`,
          `    web gets it as ${grant.includes("build:") ? "token while its image is built" : "/run/secrets/token"}.`,
          "    from .lando.yml, secrets.token.file",
        ].join("\n"),
      ]);

      const scope: TemplateConsentScope = {
        source: { provenance: ["remote"], locator: "synthetic", runnableDigest: "reviewed-template" },
        target: { canonicalDestination: root, mode: "new", occupancy: "missing-or-empty" },
        authority: { kind: "resolved", fingerprint: review.fingerprint },
        actions: { steps: [{ kind: "lando" }], environments: [], hostExposures: review.hostExposures },
      };
      const prompt = decideTemplateConsent(scope, { canPrompt: true });
      if (prompt.kind !== "prompt") throw new Error("Expected a scope-bound template consent prompt");
      const consent = decideTemplateConsent(scope, {
        request: { kind: "review", binding: prompt.binding, accepted: true, remember: true },
      });
      const enroll = withAppMutationLock(
        { id: "template-run", kind: "user", root },
        enrollTemplateProjectExposures({ review, consent, scope, committedLandofile: landofile }),
      ).pipe(
        Effect.provideService(StateStore, store),
        Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(temp, "private") })),
        Effect.provide(PrivateFileAccessService.layer),
      );
      const secret = {
        name: "token",
        uid: 0,
        gid: 0,
        mode: 0o444,
        source: { kind: "file" as const, path: AbsolutePath.make(outside) },
      };
      const service = makeServicePlanFixture({
        name: ServiceName.make("web"),
        ...(grant.includes("build:")
          ? { buildSecrets: [{ ...secret, id: "token" }] }
          : { secretFiles: [{ ...secret, target: PortablePath.make("/run/secrets/token") }] }),
      });
      const plan = makeAppPlanFixture({
        root: AbsolutePath.make(root),
        services: { [service.name]: service },
      });
      let asked = 0;
      const start = Effect.flatMap(requireProjectExposure, (authorize) =>
        authorize === undefined ? Effect.die("Expected the approval layer") : authorize({ landofile, plan }),
      ).pipe(
        Effect.provide(
          projectExposureApprovalLayer(undefined, () =>
            Effect.sync(() => {
              asked += 1;
              return false;
            }),
          ),
        ),
        Effect.provideService(StateStore, store),
      );

      expect((await Effect.runPromise(Effect.flip(start)))._tag).toBe("HostApprovalRequiredError");
      expect(asked).toBe(1);

      // The path the person saw must still lead to the same file when the approval is saved.
      const elsewhere = join(temp, "elsewhere");
      await Bun.write(elsewhere, "other");
      await rm(outside);
      await symlink(elsewhere, outside);
      expect((await Effect.runPromise(Effect.flip(enroll)))._tag).toBe("HostApprovalRequiredError");
      await rm(outside);
      await Bun.write(outside, "value");

      await Effect.runPromise(enroll);
      await Effect.runPromise(start);
      expect(asked).toBe(1);
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  },
);

test("scratch retains only exact engine-owned pinned infrastructure binds", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-infrastructure-")));
  try {
    const root = join(temp, "scratch");
    const destination = join(temp, "destination");
    const template = join(temp, "template");
    await Promise.all([root, destination, template].map((directory) => mkdir(directory)));
    const file = join(root, ".lando.yml");
    await Bun.write(file, "name: scratch-fixture\n");
    const landofile = await Effect.runPromise(loadLandofileFile(file));
    const mount = {
      type: "bind",
      origin: "authored",
      createHostPath: false,
      realization: "passthrough",
      source: destination,
      target: PortablePath.make("/workspace"),
      readOnly: false,
    } as const;
    const templateMount = {
      ...mount,
      source: template,
      target: PortablePath.make("/template"),
      readOnly: true,
    } as const;
    const service = makeServicePlanFixture({ mounts: [mount, templateMount] });
    const plan = makeAppPlanFixture({
      id: AppId.make("scratch-fixture-123abc"),
      root: AbsolutePath.make(root),
      extensions: { "@lando/core/scratch": {} },
      services: { [service.name]: service },
    });
    rememberProjectExposure(plan, { landofile });
    const store = makeTestStateStore().service;
    const receive = (candidate = plan) =>
      recheckProjectExposure(candidate, "lookup-only").pipe(Effect.provideService(StateStore, store));
    expect((await Effect.runPromise(Effect.flip(receive())))._tag).toBe("HostApprovalRequiredError");
    await Effect.runPromise(
      Effect.gen(function* () {
        const managedRoot = yield* pinScratchForkRoot(root);
        const sourcePin = yield* pinScratchForkRoot(template);
        const destinationPin = yield* pinScratchForkRoot(destination);
        yield* rememberScratchInfrastructureMounts(plan, {
          managedRoot,
          mounts: [
            { role: "template-source", service: service.name, mount: templateMount, sourcePin },
            { role: "destination-workspace", service: service.name, mount, sourcePin: destinationPin },
          ],
        });
      }),
    );
    await Effect.runPromise(receive());
    const extraMount = { ...mount, target: PortablePath.make("/authored") };
    const extra = {
      ...plan,
      services: {
        [service.name]: { ...service, mounts: [...service.mounts, extraMount] },
      },
    };
    expect((await Effect.runPromise(Effect.flip(receive(extra))))._tag).toBe("HostApprovalRequiredError");
    await rm(template, { recursive: true });
    await symlink(destination, template, "junction");
    expect((await Effect.runPromise(Effect.flip(receive())))._tag).toBe("HostApprovalRequiredError");
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test("scratch exposure receipts require continuity of both the project and managed owner", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-exposure-owner-")));
  try {
    const project = join(temp, "project");
    const owner = join(temp, "owner");
    await Promise.all([mkdir(project), mkdir(owner)]);
    const file = join(project, ".lando.yml");
    await Bun.write(
      file,
      "name: scratch-exposure\nservices:\n  web:\n    type: lando\n    privileged: true\n",
    );
    const landofile = await Effect.runPromise(loadLandofileFile(file));
    const service = makeServicePlanFixture({ extensions: { compose: { privileged: true } } });
    const plan = makeAppPlanFixture({
      id: AppId.make("scratch-exposure-123abc"),
      root: AbsolutePath.make(owner),
      extensions: { "@lando/core/scratch": {} },
      services: { [service.name]: service },
    });
    const store = makeTestStateStore().service;
    const recheck = recheckProjectExposure(plan, "lookup-only").pipe(
      Effect.provideService(StateStore, store),
    );
    await Effect.runPromise(admitProjectExposures(landofile).pipe(Effect.provideService(StateStore, store)));

    rememberProjectExposure(plan, { landofile });
    expect((await Effect.runPromise(Effect.flip(recheck))).items[0]?.kind).toBe("project-root");

    rememberProjectExposure(plan, {
      landofile,
      scratchOwner: {
        id: plan.id,
        owner: await pinProjectApprovalRoot(owner),
        project: await pinProjectApprovalRoot(project),
      },
    });
    await Effect.runPromise(recheck);

    await rename(owner, join(temp, "previous-owner"));
    await mkdir(owner);
    expect((await Effect.runPromise(Effect.flip(recheck))).items[0]?.kind).toBe("project-root");
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

test("an explicit scratch cwd covers only the pinned bind requested by the caller", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-cwd-approval-")));
  try {
    const root = join(temp, "scratch");
    const cwd = join(temp, "caller");
    await Promise.all([mkdir(root), mkdir(cwd)]);
    const file = join(root, ".lando.yml");
    await Bun.write(file, "name: scratch-cwd-fixture\n");
    const landofile = await Effect.runPromise(loadLandofileFile(file));
    const mount = {
      type: "bind",
      origin: "authored",
      createHostPath: false,
      realization: "passthrough",
      source: cwd,
      target: PortablePath.make("/cwd"),
      readOnly: false,
    } as const;
    const service = makeServicePlanFixture({ mounts: [mount] });
    const plan = makeAppPlanFixture({
      id: AppId.make("scratch-cwd-fixture-123abc"),
      root: AbsolutePath.make(root),
      primaryService: service.name,
      extensions: { "@lando/core/scratch": {} },
      services: { [service.name]: service },
    });
    const store = makeTestStateStore().service;
    rememberProjectExposure(plan, { landofile });
    const receive = (candidate = plan) =>
      recheckProjectExposure(candidate, "lookup-only").pipe(Effect.provideService(StateStore, store));
    expect((await Effect.runPromise(Effect.flip(receive())))._tag).toBe("HostApprovalRequiredError");
    const sourcePin = await pinProjectApprovalRoot(cwd);
    const certify = rememberExplicitScratchCwd(plan, mount.target, cwd, sourcePin);
    await Effect.runPromise(certify);
    await Effect.runPromise(receive());
    const { primaryService: _primary, ...withoutPrimary } = plan;
    expect((await Effect.runPromise(Effect.flip(receive(withoutPrimary))))._tag).toBe(
      "HostApprovalRequiredError",
    );
    const changed = {
      ...plan,
      services: {
        [service.name]: { ...service, mounts: [{ ...mount, target: PortablePath.make("/other") }] },
      },
    };
    expect((await Effect.runPromise(Effect.flip(receive(changed))))._tag).toBe("HostApprovalRequiredError");
    await rename(cwd, join(temp, "old-caller"));
    await mkdir(cwd);
    expect((await Effect.runPromise(Effect.flip(certify)))._tag).toBe("HostApprovalRequiredError");
    expect((await Effect.runPromise(Effect.flip(receive())))._tag).toBe("HostApprovalRequiredError");
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});
