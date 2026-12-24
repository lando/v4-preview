import { posix } from "node:path";
import { Schema } from "effect";
import { isWellFormedUtf16 } from "../yaml/scalar-codec.ts";
import type { AppPlan, FileSyncPlan } from "./app-plan.ts";
import { withDefaultKey } from "./default-key.ts";
import type { FileSyncSessionSpec } from "./file-sync-engine.ts";
import {
  type LandoAppKind,
  type LandoAppKindEvidence,
  landoNativeAppSlug,
  planAppKind,
} from "./physical-names.ts";
import { PortablePath } from "./primitives.ts";

// ==== Planned mounts ==========================================================
// `ServicePlan.mounts` is the one list of every container path a service gets,
// sorted shallow to deep with unique targets, so the deepest target wins.

/**
 * Who asked for a mount: the Landofile, the service type or a feature, core's
 * own derivations (exclude shadows, nested includes, Git, home), or a
 * start-time integration overlay. Absent on plans recorded before provenance.
 */
export const MountOrigin = Schema.Literals(["authored", "service", "derived", "integration"]).annotate({
  identifier: "MountOrigin",
  description: "Who declared a planned mount: the Landofile, the service type, core, or an integration.",
});
export type MountOrigin = typeof MountOrigin.Type;

const originField = Schema.optionalKey(MountOrigin).annotate({
  description: "Who declared this mount; absent on plans recorded before provenance existed.",
});

/** A host path bound into the container. */
export const BindMountPlan = Schema.Struct({
  type: Schema.Literal("bind").annotate({ description: "Mount kind." }),
  source: Schema.String.annotate({ description: "Host path." }),
  sourceIdentity: Schema.optionalKey(Schema.String).annotate({
    description:
      "Optional host source identity included in container create fingerprints; replacing the source requires a remount even when its path is unchanged.",
  }),
  target: PortablePath.annotate({ description: "Mount point inside the container." }),
  readOnly: Schema.Boolean.annotate({ description: "Whether the container sees the mount read-only." }),
  createHostPath: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the provider may create a missing host source path.",
  }),
  realization: Schema.Literals(["passthrough", "accelerated"]).annotate({
    description: "passthrough binds through the provider; accelerated routes through the file-sync engine.",
  }),
  role: Schema.optionalKey(Schema.Literal("app")).annotate({
    description: "app marks the app-source mount; a service has at most one.",
  }),
  excludes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Paths beneath this mount that belong to the service instead of the host.",
  }),
  includes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Exact entries cancel excludes and the fixed .git sync ignore; nested entries reopen host paths.",
  }),
  mountKey: Schema.optionalKey(Schema.String).annotate({
    description: "File-sync correlation key, present exactly when the mount is accelerated.",
  }),
  syncOwner: Schema.optionalKey(Schema.String).annotate({
    description:
      "Service whose file-sync session and volume realize this accelerated bind; absent means this service's own.",
  }),
  origin: originField,
  relativeTo: Schema.optionalKey(Schema.Literal("app")).annotate({
    description: "app when the source was resolved from the app root, so isolation can rebase or drop it.",
  }),
  fileMode: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 }))).annotate({
    description:
      "Permission bits for a private copy of a file source that the provider binds instead of the file.",
  }),
});
export type BindMountPlan = typeof BindMountPlan.Type;

/**
 * Fresh-volume root ownership and permission intent applied once by the
 * provider when a Lando-created volume is fresh.
 */
export const VolumeRootInitialization = Schema.Union([
  Schema.Struct({
    owner: Schema.Literal("each-writer").annotate({
      description: "Initialize the root as 0:0 mode 1777 so every writer creates its own subdirectory.",
    }),
  }),
  Schema.Struct({
    owner: Schema.Literal("user").annotate({
      description:
        "Give the fresh volume tree to a container user (explicit when `user` is set, otherwise the service container's effective non-root process identity).",
    }),
    user: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        "Explicit container user name or numeric uid[:gid] principal. When omitted, the provider resolves the service container's effective user (and skips root services).",
    }),
    mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 })).annotate({
      description:
        "POSIX permission bits applied to the volume root directory (for example 0770, 0775, or 0755).",
    }),
    mountParents: Schema.optionalKey(Schema.Array(PortablePath)).annotate({
      description:
        "Canonical parent directories of nested mounts strictly below this volume target, created before ownership is applied.",
    }),
  }),
]).annotate({
  identifier: "VolumeRootInitialization",
  description:
    "Fresh-volume root ownership and permission intent applied once by the provider when a Lando-created volume is fresh.",
});
export type VolumeRootInitialization = typeof VolumeRootInitialization.Type;

/** A named data store mounted into the container. */
export const VolumeMountPlan = Schema.Struct({
  type: Schema.Literal("volume").annotate({ description: "Mount kind." }),
  store: Schema.String.annotate({ description: "Name of the mounted data store." }),
  target: PortablePath.annotate({ description: "Mount point inside the container." }),
  readOnly: Schema.Boolean.annotate({ description: "Whether the container sees the mount read-only." }),
  subpath: Schema.optionalKey(Schema.String).annotate({
    description: "Path within the data store to mount instead of its root.",
  }),
  initialization: Schema.optionalKey(VolumeRootInitialization).annotate({
    description:
      "Fresh-volume root ownership and permission intent applied once by the provider on creation.",
  }),
  origin: originField,
});
export type VolumeMountPlan = typeof VolumeMountPlan.Type;

/** A memory-backed filesystem that lives as long as the container. */
export const TmpfsMountPlan = Schema.Struct({
  type: Schema.Literal("tmpfs").annotate({ description: "Mount kind." }),
  target: PortablePath.annotate({ description: "Mount point inside the container." }),
  readOnly: Schema.Boolean.annotate({ description: "Whether the container sees the mount read-only." }),
  options: Schema.optionalKey(Schema.String).annotate({
    description: "Canonical runtime tmpfs options such as size=64m,mode=1777; access mode is readOnly.",
  }),
  origin: originField,
});
export type TmpfsMountPlan = typeof TmpfsMountPlan.Type;

/** Largest inline mount content, measured in UTF-8 bytes. */
const INLINE_MOUNT_MAX_BYTES = 64 * 1024;

/** Permission bits an inline mount may carry: read and execute only, never write. */
const INLINE_MOUNT_MODE_BITS = 0o555;

const inlineContentBytes = (content: string): number => new TextEncoder().encode(content).length;

/**
 * A read-only file Lando writes from planned text. Providers bind an immutable,
 * content-addressed private copy, which may be shared by every app with the
 * same content and mode, so a writable copy is unrepresentable.
 */
export const InlineMountPlan = Schema.Struct({
  type: Schema.Literal("inline").annotate({ description: "Mount kind." }),
  target: PortablePath.annotate({ description: "File path inside the container." }),
  content: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter((content) => isWellFormedUtf16(content), {
        message: "Inline mount content must be well-formed UTF-8 text",
      }),
      Schema.makeFilter((content) => inlineContentBytes(content) <= INLINE_MOUNT_MAX_BYTES, {
        message: "Inline mount content must not exceed 64 KiB of UTF-8 text",
      }),
    ),
  ).annotate({ description: "UTF-8 file content, at most 64 KiB." }),
  mode: Schema.Int.pipe(
    Schema.check(
      Schema.makeFilter((mode) => mode >= 0o400 && (mode & ~INLINE_MOUNT_MODE_BITS) === 0, {
        message: "Inline mount mode must be owner-readable permission bits with no write bits (0400-0555)",
      }),
    ),
  ).annotate({ description: "File permission bits: owner-readable, never writable." }),
  readOnly: Schema.Literal(true).annotate({ description: "Inline files are always read-only." }),
  origin: originField,
});
export type InlineMountPlan = typeof InlineMountPlan.Type;

export const MountPlan = Schema.Union([BindMountPlan, VolumeMountPlan, TmpfsMountPlan, InlineMountPlan]);
export type MountPlan = typeof MountPlan.Type;

// ==== Data stores =============================================================
// Named volumes the provider creates and owns; services mount them by name.

/**
 * Storage scope — drives auto-naming for named volumes.
 */
export const StorageScope = Schema.Literals(["service", "app", "global"]).annotate({
  description: "Lifetime that owns a named store: one service, the whole app, or every app on the host.",
});
export type StorageScope = typeof StorageScope.Type;

/**
 * Data store — a named, persistent volume the provider must create.
 */
export const DataStorePlan = Schema.Struct({
  /** Provider-visible volume name (already auto-scoped). */
  name: Schema.String,
  scope: StorageScope,
  /** Storage kind; `cache` stores are cross-app shared dependency caches. */
  kind: Schema.Literals(["data", "cache"]).pipe(
    withDefaultKey("data", { description: "Data store or cross-app shared dependency cache." }),
  ),
  /** Cache identity when `kind` is `cache`. */
  key: Schema.optionalKey(Schema.String),
  /** Driver (provider-specific; `null` = default). */
  driver: Schema.optionalKey(Schema.String),
  driverOpts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}).annotate({
  description:
    "Named persistent storage in an application plan, including its ownership scope and whether it holds application data or a shared dependency cache.",
});
export type DataStorePlan = typeof DataStorePlan.Type;

// ==== Mount list helpers ======================================================
// Derivations every planner, renderer, and verifier shares.

/** Fixed sync-only ignores; these never create volume overlays. */
export const VCS_SYNC_IGNORES = [".git"] as const;

interface MountListOwner {
  readonly mounts: ReadonlyArray<MountPlan>;
}

/** The app-source mount, absent when the service does not mount the app. */
export const serviceAppMount = (service: MountListOwner): BindMountPlan | undefined =>
  service.mounts.find((mount): mount is BindMountPlan => mount.type === "bind" && mount.role === "app");

const targetDepth = (target: string): number =>
  target.split("/").filter((segment) => segment.length > 0).length;

/** Mounts ordered shallow to deep, then by target, so a deeper target always mounts over its parent. */
export const orderMounts = <M extends MountPlan>(mounts: ReadonlyArray<M>): M[] =>
  [...mounts].sort((left, right) => {
    const depth = targetDepth(left.target) - targetDepth(right.target);
    if (depth !== 0) return depth;
    if (left.target < right.target) return -1;
    if (left.target > right.target) return 1;
    return 0;
  });

/** The first container target claimed by more than one mount, if any. */
export const duplicateMountTarget = (mounts: ReadonlyArray<MountPlan>): string | undefined => {
  const seen = new Set<string>();
  for (const mount of mounts) {
    if (seen.has(mount.target)) return mount.target;
    seen.add(mount.target);
  }
  return undefined;
};

/**
 * Whether a mount at container path `outer` covers `inner`: the same path or one
 * of its ancestors, compared after POSIX normalization.
 */
export const mountTargetCovers = (outer: string, inner: string): boolean => {
  const ancestor = posix.normalize(outer).replace(/\/+$/u, "");
  const path = posix.normalize(inner).replace(/\/+$/u, "");
  return ancestor === path || path.startsWith(`${ancestor}/`);
};

export const canonicalMountEntry = (entry: string): string =>
  entry === "" || entry.split("/").includes("..")
    ? entry
    : posix.normalize(entry).replace(/\/+$/u, "") || "/";

/** Excludes left after exact `includes` entries cancel them. */
export const effectiveExcludes = (bind: Pick<BindMountPlan, "excludes" | "includes">): readonly string[] => {
  const includes = new Set(bind.includes ?? []);
  return (bind.excludes ?? []).filter((entry) => !entry.startsWith("!") && !includes.has(entry));
};

/**
 * Ordered sync ignores for an accelerated bind: its effective excludes, the
 * relative target of every other mount beneath it, then `.git` unless included.
 */
export const bindSyncIgnores = (service: MountListOwner, bind: BindMountPlan): readonly string[] => {
  const includes = new Set(bind.includes ?? []);
  const ignores = new Set(effectiveExcludes(bind));
  const prefix = `${bind.target.replace(/\/+$/u, "")}/`;
  for (const mount of service.mounts) {
    if (mount !== bind && mount.target.startsWith(prefix)) ignores.add(mount.target.slice(prefix.length));
  }
  for (const entry of VCS_SYNC_IGNORES) {
    if (!includes.has(entry)) ignores.add(entry);
  }
  return [...ignores];
};

/** What names an app's sync volumes: a plan, whose kind never comes from a session it carries. */
type FileSyncVolumeApp = { readonly name: string } & LandoAppKindEvidence;

const volumeNameSegment = (value: string): string => value.replace(/[^a-zA-Z0-9_.-]/gu, "-");

/** The start every sync volume name of this app shares, and no other app's kind can produce. */
export const fileSyncVolumePrefix = (app: FileSyncVolumeApp): string =>
  volumeNameSegment(`${landoNativeAppSlug({ slug: app.name, kind: app.kind, extensions: app.extensions })}-`);

/**
 * The one name of a sync volume. The planner, the service container's mount, storage reports, and
 * the provider that creates the volume all call it with the plan, so they cannot disagree.
 */
export const fileSyncVolumeName = (app: FileSyncVolumeApp, serviceName: string, mountKey: string): string =>
  `${fileSyncVolumePrefix(app)}${volumeNameSegment(`${serviceName}-${mountKey}`)}`;

/** The service whose file-sync session realizes an accelerated bind: its `syncOwner`, else the mounting service. */
export const fileSyncOwner = (serviceName: string, bind: Pick<BindMountPlan, "syncOwner">): string =>
  bind.syncOwner ?? serviceName;

/** One accelerated bind's expected file-sync session, derived from the plan alone. */
export interface PlannedFileSyncSession {
  readonly service: string;
  readonly mountKey: string;
  readonly source: string;
  readonly targetPath: PortablePath;
  readonly volumeName: string;
  readonly excludes: readonly string[];
}

/**
 * The single derivation of the sessions an app's accelerated binds need. The
 * planner builds `AppPlan.fileSync` from it and verifiers compare against it.
 * A bind that names a `syncOwner` shares that service's session and adds none.
 * A bind marked accelerated without a `mountKey`, or whose owner is missing
 * from the plan or has no accelerated bind of the same key and source, yields
 * `undefined`.
 */
export const plannedFileSyncSessions = (plan: {
  readonly name: string;
  readonly kind?: LandoAppKind | undefined;
  readonly extensions?: Readonly<Record<string, unknown>> | undefined;
  readonly services: Readonly<Record<string, MountListOwner>>;
}): readonly PlannedFileSyncSession[] | undefined => {
  const sessions: PlannedFileSyncSession[] = [];
  for (const [serviceName, service] of Object.entries(plan.services)) {
    for (const mount of service.mounts) {
      if (mount.type !== "bind" || mount.realization !== "accelerated") continue;
      if (mount.mountKey === undefined) return undefined;
      if (mount.syncOwner !== undefined) {
        const owned = plan.services[mount.syncOwner]?.mounts.some(
          (candidate) =>
            candidate.type === "bind" &&
            candidate.realization === "accelerated" &&
            candidate.syncOwner === undefined &&
            candidate.mountKey === mount.mountKey &&
            candidate.source === mount.source,
        );
        if (owned !== true) return undefined;
        continue;
      }
      sessions.push({
        service: serviceName,
        mountKey: mount.mountKey,
        source: mount.source,
        targetPath: mount.target,
        volumeName: fileSyncVolumeName(plan, serviceName, mount.mountKey),
        excludes: bindSyncIgnores(service, mount),
      });
    }
  }
  return sessions;
};

// ==== File-sync session coverage ==============================================
// Structural verification shared by the engine and providers.

export type FileSyncCoverageEntry = Pick<FileSyncPlan, "session">;

/** Plan shape required to verify accelerated session coverage. */
export type FileSyncCoveragePlan = Pick<AppPlan, "id" | "name" | "root" | "extensions"> & {
  readonly kind?: LandoAppKind | undefined;
  readonly services: Readonly<Record<string, MountListOwner>>;
  readonly fileSync: ReadonlyArray<FileSyncCoverageEntry>;
};

/**
 * True when every accelerated bind has exactly one matching session and no
 * extras or duplicates, with exact derived ignores from
 * {@link plannedFileSyncSessions}. Providers may pass realpath-aware
 * `pathEquals`; the default is string equality.
 */
export const hasStructuralFileSyncCoverage = (
  plan: FileSyncCoveragePlan,
  options?: {
    readonly sessions?: ReadonlyArray<FileSyncSessionSpec>;
    readonly pathEquals?: (left: string, right: string) => boolean;
  },
): boolean => {
  const sessions = options?.sessions ?? plan.fileSync.map((entry) => entry.session);
  // Derive the kind from the plan itself (explicit kind wins, then the scratch
  // stamp, then the global id), never from the sessions being verified: a
  // tampered session kind must not select its own namespace.
  const kind = plan.kind ?? planAppKind(plan);
  const expected = plannedFileSyncSessions({ ...plan, kind });
  const pathEquals = options?.pathEquals ?? ((left: string, right: string) => left === right);
  if (
    expected === undefined ||
    expected.length === 0 ||
    sessions.length !== expected.length ||
    plan.fileSync.length !== expected.length
  )
    return false;

  const plannedKeys = new Set<string>();
  for (const entry of plan.fileSync) {
    const key = `${entry.session.service}/${entry.session.mountKey}`;
    if (
      entry.session.app.kind !== kind ||
      plannedKeys.has(key) ||
      !expected.some(
        (mount) => mount.service === entry.session.service && mount.mountKey === entry.session.mountKey,
      )
    )
      return false;
    plannedKeys.add(key);
  }
  const seen = new Set<string>();
  return sessions.every((session) => {
    const key = `${session.service}/${session.mountKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const mount = expected.find(
      (candidate) => candidate.service === session.service && candidate.mountKey === session.mountKey,
    );
    if (mount === undefined) return false;
    const expectedExcludes = mount.excludes;
    return (
      session.app.kind === kind &&
      session.app.id === plan.id &&
      pathEquals(session.app.root, plan.root) &&
      session.permissions === undefined &&
      pathEquals(session.source, mount.source) &&
      session.mode === "two-way-safe" &&
      session.excludes.length === expectedExcludes.length &&
      session.excludes.every((exclude, index) => exclude === expectedExcludes[index]) &&
      session.target._tag === "volume" &&
      session.target.name === mount.volumeName &&
      session.target.path === mount.targetPath
    );
  });
};
