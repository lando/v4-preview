import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore as makePluginStateStoreWithAccess } from "@lando/engine/plugins/context-state";
import { persistAppliedPlan } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type FileSyncSessionSpec,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  fileSyncVolumeName,
} from "@lando/sdk/schema";
import { makeStateStore as makeStateStoreUsing } from "@lando/state-store/service";
import { DateTime, Effect } from "effect";
import { inspectAppliedFileSync, verifiedFileSyncSessions } from "../src/applied-file-sync.ts";

import { ownerOnlyFileAccess } from "./private-file-access.ts";

const makePluginStateStore = (
  store: Parameters<typeof makePluginStateStoreWithAccess>[0],
  root: Parameters<typeof makePluginStateStoreWithAccess>[1],
) => makePluginStateStoreWithAccess(store, root, ownerOnlyFileAccess);
const makeStateStore = () => makeStateStoreUsing({ privateFileAccess: ownerOnlyFileAccess });

const providerId = ProviderId.make("lando");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "applied-file-sync.test",
  runtime: 4 as const,
};

const web: ServicePlan = {
  name: ServiceName.make("web"),
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "server.js"],
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const acceleratedPlan = (root: AbsolutePath, sessionRoot: AbsolutePath): AppPlan => {
  const id = AppId.make("applied-sync");
  const session: FileSyncSessionSpec = {
    app: { kind: "user", id, root: sessionRoot },
    service: web.name,
    mountKey: "app-mount",
    source: sessionRoot,
    target: {
      _tag: "volume",
      name: fileSyncVolumeName("applied-sync", web.name, "app-mount"),
      path: PortablePath.make("/app"),
    },
    mode: "two-way-safe",
    excludes: ["node_modules", ".git"],
  };
  return {
    id,
    name: "applied-sync",
    slug: "applied-sync",
    root,
    provider: providerId,
    services: {
      [web.name]: {
        ...web,
        mounts: [
          {
            type: "bind",
            role: "app",
            source: sessionRoot,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "accelerated",
            excludes: ["node_modules", "vendor"],
            includes: ["vendor", "./.git/"],
            mountKey: "app-mount",
          },
        ],
      },
    },
    routes: [],
    stores: [],
    fileSync: [{ engineId: "mutagen", session }],
    metadata,
    extensions: {},
  };
};

describe("verifiedFileSyncSessions", () => {
  test.each([
    ["applied-sync-web-app-mount", "unknown"],
    ["applied-sync-web-mount-deadbeef", "unknown"],
    ["applied-sync-web-mount-0", "missing"],
  ] as const)("classifies an unlabelled previous sync volume %s as %s", async (name, status) => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-sync-name-"));
    try {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      const plan = acceleratedPlan(AbsolutePath.make("/repo"), AbsolutePath.make("/repo"));
      const current = { ...plan, services: { [web.name]: web }, fileSync: [] };
      const api = {
        request: () =>
          Effect.succeed({ status: 200, body: JSON.stringify({ Volumes: [{ Name: name, Labels: {} }] }) }),
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, api, current))).toEqual({ status });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("accepts volume overlays when their relative targets are ignored", () => {
    // Given a session covering node_modules without an app-mount exclude.
    const prior = acceleratedPlan(AbsolutePath.make("/repo"), AbsolutePath.make("/repo"));
    const service = prior.services[web.name];
    if (service === undefined) throw new Error("Expected service");
    const appBind = service.mounts.find((mount) => mount.type === "bind" && mount.role === "app");
    if (appBind === undefined || appBind.type !== "bind") throw new Error("Expected app mount");
    const stored: AppPlan = {
      ...prior,
      services: {
        [web.name]: {
          ...service,
          mounts: [
            {
              ...appBind,
              excludes: [],
              includes: [],
            },
            {
              type: "volume",
              store: "dependencies",
              target: PortablePath.make("/app/node_modules"),
              readOnly: false,
            },
          ],
        },
      },
    };
    // When verifying the persisted sessions.
    const sessions = verifiedFileSyncSessions(stored);
    // Then the volume overlay is recognized as covered via bindSyncIgnores.
    expect(sessions).toEqual(prior.fileSync.map(({ session }) => session));
  });

  test("accepts a session recorded under a realpath-equivalent legacy root", async () => {
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-applied-sync-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    try {
      const prior = acceleratedPlan(canonical, legacy);
      const sessions = verifiedFileSyncSessions(prior);
      expect(sessions).toEqual(prior.fileSync.map(({ session }) => session));
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
    }
  });

  test("inspects a persisted legacy applied plan as accelerated, not unknown", async () => {
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-applied-sync-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    const stateDir = await mkdtemp(join(tmpdir(), "lando-applied-sync-state-"));
    const prior = acceleratedPlan(canonical, legacy);
    const current = acceleratedPlan(canonical, canonical);
    try {
      const state = makePluginStateStore(makeStateStore(), AbsolutePath.make(stateDir));
      await Effect.runPromise(persistAppliedPlan(state, prior));
      const emptyApi = {
        request: () => Effect.succeed({ status: 200, body: JSON.stringify({ Volumes: [] }) }),
      };
      expect(await Effect.runPromise(inspectAppliedFileSync(state, emptyApi, current))).toEqual({
        status: "accelerated",
        engineId: "mutagen",
        sessions: prior.fileSync.map(({ session }) => session),
      });
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

describe("verifiedFileSyncSessions exclusion coverage", () => {
  const patternsPlan = (): AppPlan => acceleratedPlan(AbsolutePath.make("/repo"), AbsolutePath.make("/repo"));

  test("accepts historical exact-pattern entries and rejects omitted filters", () => {
    const base = patternsPlan();
    const patterns = {
      ...base,
      fileSync: base.fileSync.map((entry) => ({ ...entry, session: { ...entry.session } })),
    };
    const unfiltered = {
      ...base,
      fileSync: base.fileSync.map((entry) => ({
        ...entry,
        session: { ...entry.session, excludes: [] },
      })),
    };
    const historical = base;

    expect(verifiedFileSyncSessions(patterns)).toEqual(patterns.fileSync.map(({ session }) => session));
    expect(verifiedFileSyncSessions(unfiltered)).toBeUndefined();
    expect(verifiedFileSyncSessions(historical)).toEqual(historical.fileSync.map(({ session }) => session));
  });

  test("rejects excludes, source, target, mode, permissions, id, duplicate, missing, and orphan tampering", () => {
    const base = patternsPlan();
    const session = base.fileSync[0]?.session;
    if (session === undefined) throw new Error("expected session");

    const withSession = (next: FileSyncSessionSpec): AppPlan => ({
      ...base,
      fileSync: [
        {
          engineId: "mutagen",
          session: next,
        },
      ],
    });

    expect(verifiedFileSyncSessions(withSession({ ...session, excludes: ["node_modules"] }))).toBeUndefined();
    expect(
      verifiedFileSyncSessions(withSession({ ...session, excludes: [...session.excludes].reverse() })),
    ).toBeUndefined();
    expect(verifiedFileSyncSessions(withSession({ ...session, excludes: [] }))).toBeUndefined();
    expect(
      verifiedFileSyncSessions(withSession({ ...session, source: AbsolutePath.make("/other") })),
    ).toBeUndefined();
    expect(
      verifiedFileSyncSessions(
        withSession({
          ...session,
          target: { _tag: "volume", name: "wrong", path: PortablePath.make("/app") },
        }),
      ),
    ).toBeUndefined();
    expect(verifiedFileSyncSessions(withSession({ ...session, mode: "one-way-safe" }))).toBeUndefined();
    expect(
      verifiedFileSyncSessions(withSession({ ...session, permissions: { owner: "node" } })),
    ).toBeUndefined();
    expect(
      verifiedFileSyncSessions(withSession({ ...session, app: { ...session.app, id: AppId.make("other") } })),
    ).toBeUndefined();
    expect(
      verifiedFileSyncSessions({
        ...base,
        fileSync: [
          { engineId: "mutagen", session },
          { engineId: "mutagen", session: { ...session } },
        ],
      }),
    ).toBeUndefined();
    expect(verifiedFileSyncSessions({ ...base, fileSync: [] })).toBeUndefined();
    expect(verifiedFileSyncSessions(withSession({ ...session, mountKey: "orphan-mount" }))).toBeUndefined();
  });

  test("preserves sameRealpath equivalence for coverage", async () => {
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-cov-sync-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    try {
      const patterns = acceleratedPlan(canonical, legacy);
      const unfiltered: AppPlan = {
        ...patterns,
        fileSync: patterns.fileSync.map((entry) => ({
          ...entry,
          session: { ...entry.session, excludes: [] },
        })),
      };
      expect(verifiedFileSyncSessions(patterns)).toEqual(patterns.fileSync.map(({ session }) => session));
      expect(verifiedFileSyncSessions(unfiltered)).toBeUndefined();
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
    }
  });
});
