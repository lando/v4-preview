import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbsolutePath,
  type AppPlan,
  type BindMountPlan,
  PortablePath,
  type SecretFilePlan,
  ServiceName,
} from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { isolateScratchMounts, rebindScratchAppMounts } from "../../src/scratch-app/mount-isolation.ts";
import * as Events from "../../src/services/event-service.ts";
import { plan, service } from "../operations/info-storage-fixture.ts";

const bind = (source: string, target: string, extra: Partial<BindMountPlan> = {}): BindMountPlan => ({
  type: "bind",
  source,
  target: PortablePath.make(target),
  readOnly: false,
  realization: "accelerated",
  relativeTo: "app",
  origin: "authored",
  mountKey: target,
  ...extra,
});

const absoluteBind = (source: string, target: string): BindMountPlan => {
  const { relativeTo: _relativeTo, ...mount } = bind(source, target);
  return mount;
};

test.each([
  ["/project", "/project/config/dev", "/cwd", "/cwd/config/dev"],
  ["C:\\project", "C:\\shared", "D:\\cwd", "D:\\shared"],
  [
    "\\\\host\\share\\project",
    "\\\\host\\share\\project\\config",
    "\\\\other\\share\\cwd",
    "\\\\other\\share\\cwd\\config",
  ],
] as const)(
  "cwd rebases app-relative binds in every service using root platform %s",
  (root, source, cwd, expected) => {
    // Given a secondary service with a non-mirroring relative bind and an absolute sibling.
    const name = ServiceName.make("worker");
    const relativeBind = bind(source, "/etc/config");
    const absolute = absoluteBind(source, "/absolute");
    const session = {
      app: { kind: "user" as const, id: plan.id, root: AbsolutePath.make(root) },
      service: name,
      mountKey: "/etc/config",
      source: AbsolutePath.make(source),
      target: { _tag: "volume" as const, name: "sync", path: PortablePath.make("/") },
      mode: "two-way-safe" as const,
      excludes: [],
    };
    const input: AppPlan = makeAppPlanFixture({
      ...plan,
      root: AbsolutePath.make(root),
      services: {
        [service.name]: service,
        [name]: makeServicePlanFixture({ ...service, name, mounts: [relativeBind, absolute] }),
      },
      fileSync: [{ engineId: "mutagen", session }],
      primaryService: plan.primaryService,
    });
    // When bare cwd isolation is applied.
    const result = rebindScratchAppMounts(input, cwd);
    // Then the relative bind is plain passthrough, independent of its container target.
    expect(result.services[name]?.mounts[0]).toMatchObject({ source: expected, realization: "passthrough" });
    expect(result.services[name]?.mounts[0]).not.toHaveProperty("mountKey");
    expect(result?.services[name]?.mounts[1]).toEqual(absolute);
    expect(result?.fileSync).toEqual([]);
  },
);

test("cwd rebases secrets read from project files and leaves every other source alone", () => {
  const secret = (name: string, source: SecretFilePlan["source"]): SecretFilePlan => ({
    name,
    target: PortablePath.make(`/run/secrets/${name}`),
    uid: 0,
    gid: 0,
    mode: 0o444,
    source,
  });
  const file = (path: string, extra: { readonly relativeTo?: "app" } = {}) =>
    ({ kind: "file", path: AbsolutePath.make(path), ...extra }) as const;
  const absolute = secret("absolute", file("/etc/token"));
  const variable = secret("variable", { kind: "environment", variable: "TOKEN" });
  const input: AppPlan = makeAppPlanFixture({
    ...plan,
    root: AbsolutePath.make("/project"),
    services: {
      [service.name]: makeServicePlanFixture({
        ...service,
        secretFiles: [
          secret("relative", file("/project/config/token", { relativeTo: "app" })),
          absolute,
          variable,
        ],
        buildSecrets: [
          {
            name: "npm",
            id: "npm",
            uid: 0,
            gid: 0,
            mode: 0o444,
            source: file("/project/.npm", { relativeTo: "app" }),
          },
        ],
      }),
    },
    primaryService: plan.primaryService,
  });

  const rebound = rebindScratchAppMounts(input, "/cwd").services[service.name];
  expect(rebound?.buildSecrets).toMatchObject([
    { id: "npm", source: file("/cwd/.npm", { relativeTo: "app" }) },
  ]);
  expect(rebound?.secretFiles).toEqual([
    secret("relative", file("/cwd/config/token", { relativeTo: "app" })),
    absolute,
    variable,
  ]);
});

test("owned-root isolation drops lexical and symlink escapes, including missing descendants", async () => {
  // Given a scratch root with safe and escaping links.
  const directory = await mkdtemp(join(tmpdir(), "lando-scratch-containment-"));
  try {
    const root = join(directory, "root");
    await mkdir(join(root, "safe"), { recursive: true });
    await mkdir(join(directory, "outside"));
    await symlink(join(directory, "outside"), join(root, "escape"), "dir");
    await symlink(join(root, "safe"), join(root, "inside"), "dir");
    const mounts = [
      bind(root, "/app", { role: "app", origin: "service" }),
      bind(join(root, "..", "outside"), "/lexical"),
      bind(join(root, "escape"), "/symlink"),
      bind(join(root, "escape", "missing", "child"), "/missing"),
      bind(join(root, "inside", "missing"), "/safe"),
      absoluteBind(join(directory, "outside"), "/absolute"),
    ];
    const input: AppPlan = makeAppPlanFixture({
      ...plan,
      root: AbsolutePath.make(root),
      services: { [service.name]: makeServicePlanFixture({ ...service, mounts }) },
      fileSync: mounts.map((mount) => ({
        engineId: "mutagen",
        session: {
          app: { kind: "user", id: plan.id, root: AbsolutePath.make(root) },
          service: service.name,
          mountKey: mount.target,
          source: AbsolutePath.make(mount.source),
          target: { _tag: "volume", name: "sync", path: mount.target },
          mode: "two-way-safe",
          excludes: [],
        },
      })),
      primaryService: plan.primaryService,
    });
    // When acquisition checks the materialized root.
    const { result, warnings } = await Effect.runPromise(
      Effect.gen(function* () {
        const result = yield* isolateScratchMounts(input, false);
        const events = yield* EventService;
        return { result, warnings: yield* events.query("message.warn") };
      }).pipe(Effect.provide(Events.layer)),
    );
    // Then only contained and absolute sources survive, with one warning per rejection.
    expect(result.services[service.name]?.mounts.map((mount) => String(mount.target))).toEqual([
      "/app",
      "/safe",
      "/absolute",
    ]);
    expect(result.fileSync.map(({ session }) => session.mountKey)).toEqual(["/app", "/safe", "/absolute"]);
    expect(warnings).toHaveLength(3);
    for (const target of ["/lexical", "/symlink", "/missing"])
      expect(
        warnings.filter(
          (warning) =>
            warning.code === "LANDO_SCRATCH_MOUNT_DROPPED" &&
            warning.context?.service === String(service.name) &&
            warning.context?.target === target,
        ),
      ).toHaveLength(1);
    // Each dropped mount says how to keep it.
    for (const warning of warnings)
      expect(warning.remediation).toBe(
        "Use a mount source inside the scratch root if the service needs this mount.",
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("fork baked removes relative binds and only derived descendants of their targets", async () => {
  // Given app and relative mounts from the original root with different ownership below them.
  const mounts = [
    bind("/original", "/app", { role: "app" }),
    bind("/original/config", "/config"),
    {
      type: "volume" as const,
      origin: "derived" as const,
      store: "vendor",
      target: PortablePath.make("/app/vendor"),
      readOnly: false,
    },
    {
      type: "volume" as const,
      origin: "authored" as const,
      store: "data",
      target: PortablePath.make("/app/data"),
      readOnly: false,
    },
    absoluteBind("/absolute", "/app/shared"),
    {
      type: "tmpfs" as const,
      origin: "derived" as const,
      target: PortablePath.make("/config/cache"),
      readOnly: false,
    },
  ];
  const input = { ...plan, services: { [service.name]: { ...service, mounts } } };
  // When baked isolation suppresses original app-relative sources.
  const result = await Effect.runPromise(
    isolateScratchMounts(input, true).pipe(Effect.provide(Events.layer)),
  );
  // Then authored descendants and absolute binds remain.
  expect(result.services[service.name]?.mounts.map((mount) => String(mount.target))).toEqual([
    "/app/data",
    "/app/shared",
  ]);
});

test("fork baked retains derived mounts owned by a nested absolute bind", async () => {
  // Given a removed app bind surrounding a retained absolute include and its derived mounts.
  const include = absoluteBind("/absolute/sdk", "/app/vendor/acme/sdk");
  const nested = bind("/absolute/sdk/src", "/app/vendor/acme/sdk/src", {
    origin: "derived",
  });
  const mounts = [
    bind("/original", "/app", { role: "app" }),
    include,
    nested,
    {
      type: "volume" as const,
      origin: "derived" as const,
      store: "node-modules",
      target: PortablePath.make("/app/vendor/acme/sdk/node_modules"),
      readOnly: false,
    },
    {
      type: "tmpfs" as const,
      origin: "derived" as const,
      target: PortablePath.make("/app/cache"),
      readOnly: false,
    },
  ];
  const input: AppPlan = makeAppPlanFixture({
    ...plan,
    services: { [service.name]: makeServicePlanFixture({ ...service, mounts }) },
    fileSync: [mounts[0], include, nested].flatMap((mount) =>
      mount?.type === "bind"
        ? [
            {
              engineId: "mutagen",
              session: {
                app: { kind: "user" as const, id: plan.id, root: plan.root },
                service: service.name,
                mountKey: mount.target,
                source: AbsolutePath.make(mount.source),
                target: { _tag: "volume" as const, name: "sync", path: mount.target },
                mode: "two-way-safe" as const,
                excludes: [],
              },
            },
          ]
        : [],
    ),
    primaryService: plan.primaryService,
  });
  // When baked isolation removes app-relative owners.
  const result = await Effect.runPromise(
    isolateScratchMounts(input, true).pipe(Effect.provide(Events.layer)),
  );
  // Then the deepest non-derived owner protects its includes, shadows, and sessions.
  expect(result.services[service.name]?.mounts).toEqual(mounts.slice(1, 4));
  expect(result.fileSync).toEqual(input.fileSync.slice(1));
});

test("keeps inline files, which have no host source, through cwd rebasing and both isolations", async () => {
  // Given an inline file beneath the app mount, next to a relative bind that isolation removes.
  const file = {
    type: "inline" as const,
    origin: "service" as const,
    target: PortablePath.make("/app/settings.ini"),
    content: "memory_limit = 1G\n",
    mode: 0o444,
    readOnly: true as const,
  };
  const mounts = [bind("/original", "/app", { role: "app" }), bind("/original/config", "/config"), file];
  const input = { ...plan, services: { [service.name]: { ...service, mounts } } };
  // When
  const rebased = rebindScratchAppMounts(input, "/cwd");
  const [owned, baked] = await Effect.runPromise(
    Effect.all([isolateScratchMounts(input, false), isolateScratchMounts(input, true)]).pipe(
      Effect.provide(Events.layer),
    ),
  );
  // Then
  for (const result of [rebased, owned, baked])
    expect(result.services[service.name]?.mounts.filter((mount) => mount.type === "inline")).toEqual([file]);
  expect(baked.services[service.name]?.mounts.map((mount) => String(mount.target))).toEqual([
    "/app/settings.ini",
  ]);
});
