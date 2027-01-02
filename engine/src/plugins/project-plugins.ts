/**
 * A project's own plugins, `<app>/.lando/plugins`.
 *
 * They are the project's code, so Lando runs one only when the user approved its exact content, and it
 * runs a private copy of that content: nothing that changes the project later changes what is loaded.
 */
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type PendingApproval, pluginApproval, writeApproval } from "@lando/landofile/approval-text";
import { type DiscoveryOperation, currentDiscoveryOperation } from "@lando/landofile/operation-scope";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { HostApprovalRequiredError, causeMessage, isErrnoCode } from "@lando/sdk/errors";
import type { PluginManifest } from "@lando/sdk/schema";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStageClaims, prepareStageDirectory } from "@lando/state-store/stage-claims";
import { Array as Arr, Clock, Effect, Option, Schema } from "effect";
import { type ApprovalGrant, requireApprovals } from "../project-approval/authorize.ts";
import {
  PendingProjectApprovals,
  RoutedProjectApprovals,
  approvalsOf,
  coveredContentDigest,
  makeHostApprovalStore,
} from "../project-approval/store.ts";
import { loadInstalledPluginManifest, parseInstalledPluginManifest } from "./installed-plugin-loader.ts";
import { type InstalledPluginRegistryEntry, inspectInstalledPluginRegistry } from "./installed-registry.ts";
import type { ManifestDiagnostic, PluginManifestEntry } from "./manifest-selection.ts";
import {
  PLUGIN_COMMAND_INPUTS_NAMESPACE,
  type PluginPackageRoot,
  packageRootPath,
} from "./plugin-package-root.ts";

/** What one project plugin may hold, its `node_modules` included. */
export const PROJECT_PLUGIN_LIMITS = { entries: 20_000, bytes: 256 * 1024 * 1024 } as const;

const READ_CONCURRENCY = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const UNUSED_COPY_MS = 30 * DAY_MS;
const STAGE = "plugin";

type PackageEntry =
  | { readonly kind: "directory"; readonly path: string }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly executable: boolean;
      readonly size: number;
      readonly sha256: string;
    }
  /** `target` is the real target from the package's root. */
  | { readonly kind: "link"; readonly path: string; readonly target: string };

/** A package that Lando will not run, in words for the user. */
class ProjectPluginContentError extends Schema.TaggedError<ProjectPluginContentError>()(
  "ProjectPluginContentError",
  {
    reason: Schema.Literals(["refused", "changing"]),
    message: Schema.String,
    remediation: Schema.String,
  },
) {}

const refused = (message: string, remediation: string) =>
  new ProjectPluginContentError({ reason: "refused", message, remediation });

const changing = () =>
  new ProjectPluginContentError({
    reason: "changing",
    message: "Its files changed while Lando was reading them.",
    remediation: "Wait until nothing changes the plugin, then run the command again.",
  });

/** A file that is gone or became a link since its directory was listed. */
const isMoved = (cause: unknown) =>
  isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR") || isErrnoCode(cause, "ELOOP");

const contentError = (path: string) => (cause: unknown) => {
  if (cause instanceof ProjectPluginContentError) return cause;
  return isMoved(cause)
    ? changing()
    : refused(
        `Lando could not read ${JSON.stringify(path)} in it: ${causeMessage(cause)}`,
        "Make every file of the plugin readable, then run the command again.",
      );
};

const portable = (path: string) => (sep === "/" ? path : path.split(sep).join("/"));
const byPath = (left: PackageEntry, right: PackageEntry) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

const fileFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The whole file through one handle, which is never a link, a pipe, or a device. */
const readPackageFile = async (root: string, path: string, take: (size: number) => void) => {
  const handle = await open(join(root, path), fileFlags);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw specialFile(path);
    take(info.size);
    const bytes = new Uint8Array(info.size);
    let length = 0;
    while (length < info.size) {
      const { bytesRead } = await handle.read(bytes, length, info.size - length, length);
      if (bytesRead === 0) throw changing();
      length += bytesRead;
    }
    const { bytesRead: more } = await handle.read(new Uint8Array(1), 0, 1, info.size);
    if (more > 0) throw changing();
    return { bytes, executable: process.platform !== "win32" && (info.mode & 0o111) !== 0 };
  } finally {
    await handle.close();
  }
};

const specialFile = (path: string) =>
  refused(
    `${JSON.stringify(path)} in it is not a file, a folder, or a link.`,
    "Remove it from the plugin, then run the command again.",
  );

const overLimit = () =>
  refused(
    `It holds more than ${PROJECT_PLUGIN_LIMITS.entries.toLocaleString("en-US")} files and folders or ${PROJECT_PLUGIN_LIMITS.bytes / 1024 / 1024} MiB, its node_modules included.`,
    "Remove what the plugin does not need to run, such as development dependencies.",
  );

const readLink = async (root: string, path: string): Promise<PackageEntry> => {
  const file = join(root, path);
  const written = await readlink(file);
  const target = await realpath(file).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ELOOP")) return undefined;
    throw cause;
  });
  if (target === undefined || !isPathWithin(root, target))
    throw refused(
      `The link ${JSON.stringify(path)} in it leads to ${JSON.stringify(written)}, ${target === undefined ? "which does not exist" : "outside the plugin"}.`,
      "Replace the link with the files it stands for, or remove it.",
    );
  return { kind: "link", path: portable(path), target: portable(relative(root, target)) };
};

/** Everything under `root`, a folder before what is in it. It never follows a link. */
const walk = async function* (root: string) {
  const pending = [""];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop())
    for (const child of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, child.name);
      if (child.isDirectory()) pending.push(path);
      yield { path, child };
    }
};

/** Names only. Files are read afterwards, a few at a time. */
const listPackage = async (root: string) => {
  const files: string[] = [];
  const entries: PackageEntry[] = [];
  for await (const { path, child } of walk(root)) {
    if (files.length + entries.length >= PROJECT_PLUGIN_LIMITS.entries) throw overLimit();
    if (child.isDirectory()) entries.push({ kind: "directory", path: portable(path) });
    else if (child.isSymbolicLink()) entries.push(await readLink(root, path));
    else if (child.isFile()) files.push(path);
    else throw specialFile(path);
  }
  return { files, entries };
};

const scanOnce = Effect.fnUntraced(function* (root: string) {
  const listed = yield* Effect.tryPromise({ try: () => listPackage(root), catch: contentError(".") });
  let bytes = 0;
  let manifest: Uint8Array | undefined;
  const files = yield* Effect.forEach(
    listed.files,
    (path) =>
      Effect.tryPromise({
        try: async (): Promise<PackageEntry> => {
          const file = await readPackageFile(root, path, (size) => {
            bytes += size;
            if (bytes > PROJECT_PLUGIN_LIMITS.bytes) throw overLimit();
          });
          if (path === "package.json") manifest = file.bytes;
          return {
            kind: "file",
            path: portable(path),
            executable: file.executable,
            size: file.bytes.length,
            sha256: sha256Hex(file.bytes),
          };
        },
        catch: contentError(path),
      }),
    { concurrency: READ_CONCURRENCY },
  );
  return { entries: [...listed.entries, ...files].sort(byPath), manifest };
});

/** An editor or a package manager can be in the middle of a write, so look twice. */
const scanPackage = (root: string) =>
  Effect.catchIf(
    scanOnce(root),
    (error) => error.reason === "changing",
    () => scanOnce(root),
  );

const copies = makeStageClaims(
  "project plugin copy",
  (prefix) => prefix === STAGE,
  (path) => rm(path, { recursive: true, force: true }),
);

/**
 * The time of every file in a copy, 2000-01-01 in seconds. A write that isn't Lando's gives the file
 * another one.
 */
const COPIED_AT = 946_684_800;

const linkTarget = (entry: PackageEntry & { readonly kind: "link" }) =>
  relative(dirname(entry.path), entry.target) || ".";

const isAsCopied = async (file: string, entry: PackageEntry): Promise<boolean> => {
  const info = await lstat(file);
  // The umask can narrow what others may do, in a folder that they can't enter anyway.
  const allows = (bits: number) => process.platform === "win32" || (info.mode & 0o700) === bits;
  switch (entry.kind) {
    case "directory":
      return info.isDirectory() && allows(0o700);
    case "file":
      return (
        info.isFile() &&
        info.size === entry.size &&
        info.mtimeMs === COPIED_AT * 1000 &&
        allows(entry.executable ? 0o700 : 0o600)
      );
    case "link":
      return info.isSymbolicLink() && portable(await readlink(file)) === portable(linkTarget(entry));
    default:
      return entry satisfies never;
  }
};

/**
 * What in `copy` is not as Lando made it: entries to write again, and names to remove. Undefined when
 * there is no copy.
 */
const findDamage = (copy: string, entries: readonly PackageEntry[]) =>
  Effect.tryPromise({
    try: async () => {
      const found = await lstat(copy).catch((cause: unknown) => {
        if (isErrnoCode(cause, "ENOENT")) return undefined;
        throw cause;
      });
      if (found?.isDirectory() !== true) return undefined;
      const expected = new Set(entries.map(({ path }) => path));
      const list = async () => {
        const paths: string[] = [];
        for await (const { path } of walk(copy)) paths.push(portable(path));
        return paths;
      };
      // Another command can be removing what does not belong here, so look twice.
      const present = await list().catch(list);
      const names = new Set(present);
      const intact = await Promise.all(
        entries.map(
          (entry) => names.has(entry.path) && isAsCopied(join(copy, entry.path), entry).catch(() => false),
        ),
      );
      return {
        changed: entries.filter((_, index) => !intact[index]),
        extra: present.filter((path) => !expected.has(path)),
      };
    },
    catch: copyError,
  });

/**
 * Write what was hashed: each file is read again, and only the same bytes are written. Without
 * `wanted`, all of it.
 */
const writeCopy = Effect.fnUntraced(function* (
  root: string,
  copy: string,
  entries: readonly PackageEntry[],
  wanted = new Set(entries),
) {
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(copy, { mode: 0o755 });
      for (const entry of entries)
        if (entry.kind === "directory") await mkdir(join(copy, entry.path), { mode: 0o755 });
    },
    catch: copyError,
  });
  yield* Effect.forEach(
    entries.filter((entry) => entry.kind === "file").filter((entry) => wanted.has(entry)),
    (entry) =>
      Effect.gen(function* () {
        const { bytes, executable } = yield* Effect.tryPromise({
          try: () => readPackageFile(root, entry.path, () => {}),
          catch: contentError(entry.path),
        });
        if (executable !== entry.executable || sha256Hex(bytes) !== entry.sha256) return yield* changing();
        yield* Effect.tryPromise({
          try: async () => {
            const file = join(copy, entry.path);
            await writeFile(file, bytes, { flag: "wx", mode: executable ? 0o755 : 0o644 });
            await utimes(file, COPIED_AT, COPIED_AT);
          },
          catch: copyError,
        });
      }),
    { concurrency: READ_CONCURRENCY, discard: true },
  );
  yield* Effect.tryPromise({
    try: async () => {
      for (const entry of entries)
        if (entry.kind === "link" && wanted.has(entry)) {
          const target = entries.find((other) => other.path === entry.target);
          await symlink(linkTarget(entry), join(copy, entry.path), target?.kind === "file" ? "file" : "dir");
        }
    },
    catch: copyError,
  });
});

const copyError = (cause: unknown) =>
  refused(
    `Lando could not keep its own copy of it: ${causeMessage(cause)}`,
    "Check that Lando's data folder is writable and the disk has room, then run the command again.",
  );

/**
 * Put `copy` right while other Lando processes may be importing from it: the folder stays, and each file
 * is replaced by a rename, so a name that was right is never missing and never half written.
 */
const repairCopy = (
  copy: string,
  staged: string,
  { changed, extra }: { readonly changed: readonly PackageEntry[]; readonly extra: readonly string[] },
) =>
  Effect.tryPromise({
    try: async () => {
      for (const path of extra) await rm(join(copy, path), { recursive: true, force: true });
      for (const entry of changed) {
        const file = join(copy, entry.path);
        const isDirectory = (await lstat(file).catch(() => undefined))?.isDirectory() === true;
        if (entry.kind === "directory") {
          if (!isDirectory) await rm(file, { force: true });
          await mkdir(file, { recursive: true, mode: 0o755 });
          await chmod(file, 0o755);
        } else {
          if (isDirectory) await rm(file, { recursive: true, force: true });
          await rename(join(staged, entry.path), file);
        }
      }
    },
    catch: copyError,
  }).pipe(Effect.uninterruptible);

/** Whether only the user can enter the folder of the copies. Windows needs another process to tell. */
const isPrivate = async (directory: string) => {
  if (process.platform === "win32") return true;
  const info = await lstat(directory).catch(() => undefined);
  return info?.isDirectory() === true && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
};

/** Lando's own copy of a package, made once for each content. */
const privateCopy = Effect.fnUntraced(function* (
  root: string,
  entries: readonly PackageEntry[],
  digest: string,
) {
  const { projectPluginsDir: directory, roots } = yield* PathsService;
  const copy = join(directory, digest);
  const now = yield* Clock.currentTimeMillis;
  const access = yield* PrivateFileAccessService;
  const prepareStage = Effect.tryPromise({
    try: () => prepareStageDirectory(access, directory),
    catch: copyError,
  });
  if (!(yield* Effect.promise(() => isPrivate(directory)))) yield* prepareStage;
  const damage = yield* findDamage(copy, entries);
  if (damage !== undefined && damage.changed.length + damage.extra.length === 0) {
    yield* Effect.promise(async () => {
      const { mtimeMs } = await lstat(copy);
      if (now - mtimeMs > DAY_MS) await utimes(copy, now / 1000, now / 1000);
    }).pipe(Effect.ignoreCause);
    return copy;
  }
  const stage = yield* prepareStage;
  const reserve = copies.reserve(stage, STAGE).pipe(mapFailures(copyError));
  const staged = yield* reserve;
  if (damage !== undefined) {
    yield* writeCopy(root, staged, entries, new Set(damage.changed));
    yield* repairCopy(copy, staged, damage);
    return copy;
  }
  yield* writeCopy(root, staged, entries);
  yield* Effect.tryPromise({
    try: async () => {
      // Only a name that is no folder goes: this refuses to remove one.
      await rm(copy, { force: true }).catch(() => undefined);
      await rename(staged, copy);
    },
    catch: copyError,
  }).pipe(
    // Another command can have made the same copy meanwhile.
    Effect.catch((error) =>
      Effect.flatMap(findDamage(copy, entries), (other) => (other === undefined ? error : Effect.void)),
    ),
  );
  yield* Effect.forEach(
    yield* Effect.promise(() => readdir(directory).catch(() => [])),
    (name) =>
      Effect.gen(function* () {
        if (name === digest || !/^[0-9a-f]{64}$/u.test(name)) return;
        const unused = join(directory, name);
        const { mtimeMs } = yield* Effect.tryPromise(() => lstat(unused));
        if (now - mtimeMs <= UNUSED_COPY_MS) return;
        const gone = yield* reserve;
        yield* Effect.tryPromise(async () => {
          const inputs = `${sha256Hex(await realpath(unused))}.json`;
          await rename(unused, gone);
          await rm(join(roots.userCacheRoot, PLUGIN_COMMAND_INPUTS_NAMESPACE, inputs), { force: true });
        });
      }).pipe(Effect.ignoreCause),
    { discard: true },
  );
  return copy;
}, Effect.scoped);

/** An entry that no approval can help with. It is reported, and never selected. */
interface UnusablePlugin {
  readonly name: string;
  readonly cause: unknown;
}

export interface WaitingProjectPlugin {
  readonly name: string;
  readonly manifest: PluginManifest;
  readonly grant: ApprovalGrant;
}

export interface ProjectPluginSelection {
  readonly canonicalRoot: string;
  readonly approved: readonly PluginManifestEntry[];
  readonly waiting: readonly WaitingProjectPlugin[];
  /** What approving all of those covers, for the user. */
  readonly items: readonly PendingApproval[];
  /** Plugins that Lando will not run as they are, with why. */
  readonly refused: readonly { readonly name: string; readonly error: HostApprovalRequiredError }[];
  /** Those of them that the user approved, and whose files changed since they were read. */
  readonly interrupted: readonly HostApprovalRequiredError[];
  readonly unusable: readonly UnusablePlugin[];
  /** Everything the selection was made from, for telling two selections apart. */
  readonly coordinates: readonly unknown[];
}

interface ReadPlugin extends WaitingProjectPlugin {
  readonly root: PluginPackageRoot;
  readonly entries: readonly PackageEntry[];
  readonly digest: string;
}

type Outcome =
  | { readonly kind: "read"; readonly plugin: ReadPlugin }
  | { readonly kind: "refused"; readonly name: string; readonly error: HostApprovalRequiredError }
  | ({ readonly kind: "unusable" } & UnusablePlugin);

interface ProjectPluginInput {
  readonly appRoot: string;
  readonly entries: readonly (readonly [key: string, entry: InstalledPluginRegistryEntry])[];
  readonly bundled: ReadonlySet<string>;
}

const readPlugin = Effect.fnUntraced(function* (
  canonicalRoot: string,
  key: string,
  entry: InstalledPluginRegistryEntry,
  replacesBundled: boolean,
): Effect.fn.Return<Outcome> {
  const authored = resolve(canonicalRoot, packageRootPath(entry.path));
  const resolved = yield* Effect.result(
    Effect.tryPromise({ try: () => realpath(authored), catch: (cause) => cause }),
  );
  if (resolved._tag === "Failure") return { kind: "unusable", name: key, cause: resolved.failure };
  const root = resolved.success;
  const file = join(root, "package.json");
  const item = pluginApproval({ name: key, file, replacesBundled });
  const refuse = (message: string, remediation: string): Outcome => ({
    kind: "refused",
    name: key,
    error: new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items: [writeApproval(item)],
      message: `Lando cannot run the plugin ${JSON.stringify(key)}. ${message}`,
      remediation,
    }),
  });
  const scanned = yield* Effect.result(scanPackage(root));
  if (scanned._tag === "Failure") return refuse(scanned.failure.message, scanned.failure.remediation);
  const { entries, manifest: bytes } = scanned.success;
  let manifest: PluginManifest;
  try {
    manifest = parseInstalledPluginManifest(
      bytes === undefined ? "" : new TextDecoder().decode(bytes),
      join(authored, "package.json"),
    );
  } catch (cause) {
    return { kind: "unusable", name: key, cause };
  }
  if (entry.name !== key || manifest.name !== key)
    return refuse(
      `The project registers it under another name than its own, ${JSON.stringify(String(entry.name === key ? manifest.name : entry.name))}.`,
      `Use the same name in ${JSON.stringify(join(".lando", "plugins", "registry.json"))} and in the plugin's package.json.`,
    );
  const place = isPathWithin(canonicalRoot, root) ? portable(relative(canonicalRoot, root)) : root;
  const digest = coveredContentDigest("plugin", [key, entry, place, entries]);
  return {
    kind: "read",
    plugin: {
      name: key,
      manifest,
      root: { authored, canonical: root },
      entries,
      digest,
      grant: { scope: `plugin:${key}`, digests: [digest], items: [item] },
    },
  };
});

/** The plugins that still need an approval. Approvals that cannot be read count as missing. */
const withoutApproval = Effect.fnUntraced(
  function* (canonicalRoot: string, plugins: readonly ReadPlugin[]) {
    const stateStore = yield* Effect.serviceOption(StateStore);
    if (Option.isNone(stateStore)) return new Set(plugins);
    const routed = yield* RoutedProjectApprovals;
    const store = yield* makeHostApprovalStore(stateStore.value);
    const pending = yield* PendingProjectApprovals;
    const unrouted = plugins.filter(({ grant }) => {
      const approvals = approvalsOf(canonicalRoot, grant);
      const held = approvals.every((approval) =>
        routed.some(
          (other) =>
            other.canonicalRoot === approval.canonicalRoot &&
            other.scope === approval.scope &&
            other.digest === approval.digest,
        ),
      );
      if (held && pending?.replaces === canonicalRoot) pending.entries.push(...approvals);
      return !held;
    });
    const missing = new Set(
      yield* store.missing(
        canonicalRoot,
        unrouted.map(({ grant }) => grant),
      ),
    );
    return new Set(unrouted.filter(({ grant }) => missing.has(grant)));
  },
  (effect, _root, plugins) => Effect.catch(effect, () => Effect.succeed(new Set(plugins))),
);

const loadApproved = Effect.fnUntraced(function* (plugin: ReadPlugin) {
  const paths = yield* Effect.serviceOption(PathsService);
  const access = yield* Effect.serviceOption(PrivateFileAccessService);
  if (Option.isNone(paths) || Option.isNone(access))
    return yield* copyError("the runtime has no private file access");
  const copy = yield* privateCopy(plugin.root.canonical, plugin.entries, plugin.digest).pipe(
    Effect.provideService(PathsService, paths.value),
    Effect.provideService(PrivateFileAccessService, access.value),
  );
  return yield* Effect.tryPromise({
    try: async (): Promise<PluginManifestEntry> => {
      // The project's own path stays the one that messages name and module paths start from.
      const packageRoot = { authored: plugin.root.authored, canonical: await realpath(copy) };
      return { manifest: await loadInstalledPluginManifest(packageRoot), source: "app", packageRoot };
    },
    catch: (cause) => ({ _tag: "UnusablePlugin" as const, name: plugin.name, cause }),
  });
});

const selectRegistered = Effect.fn("ProjectPlugins.select")(function* ({
  appRoot,
  entries,
  bundled,
}: ProjectPluginInput): Effect.fn.Return<ProjectPluginSelection> {
  const canonicalRoot = yield* Effect.tryPromise(() => realpath(appRoot)).pipe(
    Effect.orElseSucceed(() => appRoot),
  );
  const outcomes = yield* Effect.forEach(entries, ([key, entry]) =>
    readPlugin(canonicalRoot, key, entry, bundled.has(key)),
  );
  const read = outcomes.flatMap((outcome) => (outcome.kind === "read" ? [outcome.plugin] : []));
  const missing = read.length === 0 ? new Set<ReadPlugin>() : yield* withoutApproval(canonicalRoot, read);
  const approved: PluginManifestEntry[] = [];
  const waiting: WaitingProjectPlugin[] = [];
  const refusals: ProjectPluginSelection["refused"][number][] = outcomes.filter(
    (outcome) => outcome.kind === "refused",
  );
  const interrupted: HostApprovalRequiredError[] = [];
  const unusable: UnusablePlugin[] = outcomes.filter((outcome) => outcome.kind === "unusable");
  for (const plugin of read) {
    if (missing.has(plugin)) {
      waiting.push(plugin);
      continue;
    }
    const loaded = yield* Effect.result(loadApproved(plugin));
    if (loaded._tag === "Success") approved.push(loaded.success);
    else if (loaded.failure._tag === "UnusablePlugin") unusable.push(loaded.failure);
    else {
      const error = new HostApprovalRequiredError({
        appRoot: canonicalRoot,
        items: [writeApproval(plugin.grant.items[0])],
        message: `Lando cannot run the plugin ${JSON.stringify(plugin.name)}. ${loaded.failure.message}`,
        remediation: loaded.failure.remediation,
      });
      refusals.push({ name: plugin.name, error });
      if (loaded.failure.reason === "changing") interrupted.push(error);
    }
  }
  return {
    canonicalRoot,
    approved,
    waiting,
    items: read.flatMap(({ grant }) => grant.items),
    refused: refusals,
    interrupted,
    unusable,
    coordinates: outcomes.map((outcome) =>
      outcome.kind === "read"
        ? [outcome.plugin.name, outcome.plugin.digest, !missing.has(outcome.plugin)]
        : [outcome.name, outcome.kind],
    ),
  };
});

interface ProjectPluginsInput {
  readonly appRoot: string;
  /** Names that Lando brings itself, for telling the user what a plugin replaces. */
  readonly bundled: ReadonlySet<string>;
  readonly disabled: ReadonlySet<string>;
  /** Names that the host supplies. They take the place of the project's, which never run. */
  readonly supplied?: ReadonlySet<string>;
}

const readRegistered = Effect.fnUntraced(function* (input: ProjectPluginsInput) {
  const { registry, failures } = yield* Effect.promise(() =>
    inspectInstalledPluginRegistry(join(input.appRoot, ".lando", "plugins")),
  );
  const matchedDisables = new Set<string>();
  const entries = Object.entries(registry).filter(([key, { name }]) => {
    const matched = [key, name].filter((id) => input.disabled.has(id));
    for (const id of matched) matchedDisables.add(id);
    return matched.length === 0 && input.supplied?.has(key) !== true;
  });
  return {
    failures,
    matchedDisables,
    selection: entries.length === 0 ? undefined : yield* selectRegistered({ ...input, entries }),
  };
});

type ProjectPlugins = Effect.Success<ReturnType<typeof readRegistered>>;

/** What a command read before its runtime, for the first read of the runtime. Any later read is a new one. */
const handedOver = new WeakMap<DiscoveryOperation, { readonly key: string; readonly read: ProjectPlugins }>();

const handOverKey = ({ bundled, disabled, supplied }: ProjectPluginsInput, canonicalRoot: string) =>
  JSON.stringify([canonicalRoot, ...[bundled, disabled, supplied ?? []].map((names) => [...names].sort())]);

/** Read a project's registered plugins and tell which of them the user approved. Runs none of their code. */
export const readProjectPlugins = Effect.fnUntraced(function* (input: ProjectPluginsInput) {
  const operation = currentDiscoveryOperation();
  const kept = operation && handedOver.get(operation);
  if (operation !== undefined && kept !== undefined) {
    const root = yield* Effect.promise(() => realpath(input.appRoot).catch(() => input.appRoot));
    if (kept.key === handOverKey(input, root)) {
      handedOver.delete(operation);
      return kept.read;
    }
  }
  return yield* readRegistered(input);
});

/** `readProjectPlugins` for a command that builds its runtime next, which then need not read them again. */
export const readProjectPluginsForRuntime = Effect.fnUntraced(function* (input: ProjectPluginsInput) {
  const read = yield* readRegistered(input);
  const { selection } = read;
  const operation = currentDiscoveryOperation();
  if (
    operation !== undefined &&
    selection !== undefined &&
    selection.waiting.length + selection.refused.length === 0
  )
    handedOver.set(operation, { key: handOverKey(input, selection.canonicalRoot), read });
  return read;
});

/**
 * What the caller does about a project's plugins that are not approved. `"ask"` asks for an approval,
 * `"check"` fails without one, and `"skip"` goes on without the plugins.
 */
export type ProjectPluginMode = "ask" | "check" | "skip";

/** Settle what `selection` still needs. Returns true when approvals were given, so it has to be made again. */
export const admitProjectPlugins = Effect.fnUntraced(function* (
  selection:
    | Pick<ProjectPluginSelection, "canonicalRoot" | "waiting" | "refused" | "interrupted">
    | undefined,
  mode: ProjectPluginMode,
) {
  if (selection === undefined) return false;
  // Leaving out a plugin that the user approved would change what the command does without a word.
  const [interruption] = selection.interrupted;
  if (interruption !== undefined) return yield* interruption;
  if (mode === "skip") return false;
  const [refusal] = selection.refused;
  if (refusal !== undefined) return yield* refusal.error;
  const grants = selection.waiting.map(({ grant }) => grant);
  if (!Arr.isReadonlyArrayNonEmpty(grants)) return false;
  yield* requireApprovals({ canonicalRoot: selection.canonicalRoot, grants }, mode);
  return true;
});

/** What to tell a user whose command went on without some of the project's plugins. */
export const projectPluginDiagnostics = (
  selection: ProjectPluginSelection | undefined,
): readonly ManifestDiagnostic[] => [
  ...(selection?.waiting ?? []).map(
    ({ name }): ManifestDiagnostic => ({
      _tag: "HostApprovalRequiredError",
      message: `The project's plugin ${name} waits for your approval, so Lando does not run it.`,
      remediation: "Review the plugin, then run `lando app:trust`.",
      loser: { pluginName: name, source: "app" },
    }),
  ),
  // An approval would not make Lando run these.
  ...(selection?.refused ?? []).map(
    ({ name, error }): ManifestDiagnostic => ({
      _tag: "PluginLoadError",
      message: error.message,
      remediation: error.remediation,
      loser: { pluginName: name, source: "app" },
    }),
  ),
];
