import { join } from "node:path";
import { type ManagedWorktreeLocalProof, readWorktreeLocalForRemoval } from "@lando/git/worktrees";
import { normalizeBlockText, parseFileMarker } from "@lando/managed-file/marker";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { AppWorktreeError, LandofileFormConflictError } from "@lando/sdk/errors";
import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import {
  isLandofileOverride,
  isLandofileReset,
  isPlainRecord,
  override,
  parseLandofile,
} from "@lando/sdk/landofile";
import { type AbsolutePath, type AppPlanBase, type ManagedFile, PortablePath } from "@lando/sdk/schema";
import { FileSystem, ManagedFileService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { type WorktreeIsolation, decodeWorktreeIsolation } from "../planner/worktree-isolation.ts";
import type { CheckpointStore } from "./checkpoint-stores.ts";

const localYaml = PortablePath.make(".lando.local.yml");
const localTypeScript = ".lando.local.ts";
const owner = "lando-worktree";
const id = "isolation";

const requireRegularFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem;
  const stat = yield* fs
    .lstat(path)
    .pipe(Effect.catchTag("FileNotFoundError", () => Effect.succeed(undefined)));
  if (stat !== undefined && (!stat.isFile || stat.isSymbolicLink))
    return yield* new AppWorktreeError({
      reason: "local-file-conflict",
      path,
      message: "A worktree local override is not a regular file.",
      remediation: "Move the existing entry aside before preparing this worktree.",
    });
  return stat !== undefined;
});

const readLocalYaml = Effect.fnUntraced(function* (root: string) {
  const path = join(root, localYaml);
  if (!(yield* requireRegularFile(path))) return undefined;
  const fs = yield* FileSystem;
  return yield* fs.readText(path);
});

const hasLocalTypeScript = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.as(true),
    Effect.catchTag("FileNotFoundError", () => Effect.succeed(false)),
  );
});

export const copyWorktreeLocal = Effect.fnUntraced(function* (root: string, readSettings = true) {
  const tsPath = join(root, localTypeScript);
  if (yield* hasLocalTypeScript(tsPath))
    return yield* new AppWorktreeError({
      reason: "unsupported-local-form",
      path: tsPath,
      message: "--copy-local only copies YAML; it cannot copy .lando.local.ts.",
      remediation: "Retry without --copy-local or express the settings in .lando.local.yml instead.",
    });
  const content = readSettings ? yield* readLocalYaml(root) : undefined;
  return content === undefined
    ? {}
    : yield* parseLandofile({ cwd: root, file: join(root, localYaml), content });
});

const LocalWorktreeIdentity = Schema.Struct({
  name: Schema.NonEmptyString,
  "x-lando-worktree": Schema.Struct({ slug: Schema.NonEmptyString }),
});

type WorktreeLocalData = Record<string, unknown> & {
  readonly name: string;
  readonly "x-lando-worktree": WorktreeIsolation;
};
type WorktreeLocalIntent = { readonly seeding: boolean; readonly copyLocal?: boolean };

const worktreeMarker = (content: string) => {
  const marker = parseFileMarker("landofile", content);
  return marker.kind === "found" && marker.owner === owner && marker.marker === id ? marker : undefined;
};

const matchesManagedDigest = (marker: NonNullable<ReturnType<typeof worktreeMarker>>): boolean =>
  marker.sha256 !== undefined && sha256Hex(normalizeBlockText(marker.bodyWithoutMarker)) === marker.sha256;

/** A digest mismatch is user content, even when the ownership marker is still present. */
export const proveWorktreeLocal = Effect.fnUntraced(function* (
  root: string,
): Effect.fn.Return<ManagedWorktreeLocalProof | undefined> {
  const local = yield* readWorktreeLocalForRemoval(root);
  if (local === undefined) return undefined;
  const marker = worktreeMarker(local.content);
  return marker !== undefined && matchesManagedDigest(marker) ? local.proof : undefined;
});

const parseWorktreeIdentity = (root: string, content: string) =>
  parseLandofile({ cwd: root, file: join(root, localYaml), content }).pipe(
    Effect.map(Schema.decodeUnknownOption(LocalWorktreeIdentity)),
    Effect.map((value) => (value._tag === "Some" ? value.value : undefined)),
  );

/** Read generated identity directly; never load a sibling's Landofile or includes. */
export const readLocalWorktree = Effect.fnUntraced(function* (root: string) {
  const content = yield* readLocalYaml(root);
  return content === undefined || worktreeMarker(content) === undefined
    ? undefined
    : yield* parseWorktreeIdentity(root, content);
});

export const preflightWorktreeLocal = Effect.fnUntraced(function* (
  root: AbsolutePath,
  data: WorktreeLocalData,
  intent: WorktreeLocalIntent,
) {
  const tsPath = join(root, localTypeScript);
  if (yield* hasLocalTypeScript(tsPath))
    return yield* new LandofileFormConflictError({
      layer: "local",
      yamlPath: join(root, localYaml),
      typescriptPath: tsPath,
      message: "Cannot install the worktree override while .lando.local.ts exists.",
      remediation: "Move .lando.local.ts aside, then retry worktree adoption.",
    });
  const content = yield* readLocalYaml(root);
  if (content === undefined) return "install" as const;
  const marker = worktreeMarker(content);
  const authored =
    marker !== undefined && matchesManagedDigest(marker)
      ? yield* parseLandofile({ cwd: root, file: join(root, localYaml), content })
      : undefined;
  const existing = Schema.decodeUnknownOption(LocalWorktreeIdentity)(authored);
  if (authored === undefined || existing._tag === "None")
    return yield* new AppWorktreeError({
      reason: "local-file-conflict",
      path: join(root, localYaml),
      message: "The worktree's .lando.local.yml is user-owned or has been edited; it was left unchanged.",
      remediation: "Move the existing override aside, retry adoption, then reconcile your settings.",
    });
  if (intent.seeding)
    return yield* new AppWorktreeError({
      reason: "target-worktree-configured",
      path: root,
      message: "The worktree already has a managed app override; seeding left it unchanged.",
      remediation: "Choose a fresh linked worktree or create a new one for seeding.",
    });
  const { name, "x-lando-worktree": isolation, ...settings } = data;
  const { name: _name, "x-lando-worktree": storedIsolation, ...storedSettings } = authored;
  if (existing.value.name !== name || existing.value["x-lando-worktree"].slug !== isolation.slug)
    return yield* new AppWorktreeError({
      reason: "name-in-use",
      path: root,
      message: "The adopted checkout already belongs to a different isolated Lando app.",
      remediation: "Use this worktree's existing name or choose a different checkout.",
    });
  const { isolation: stored } = decodeWorktreeIsolation(storedIsolation);
  const claimSet = (claims: readonly unknown[]) => new Set(claims.map(canonicalJson));
  if (
    stored === undefined ||
    !Bun.deepEquals(claimSet(stored.hostnames), claimSet(isolation.hostnames), true) ||
    !Bun.deepEquals(claimSet(stored.ports), claimSet(isolation.ports), true)
  )
    return yield* new AppWorktreeError({
      reason: "worktree-isolation-changed",
      path: join(root, localYaml),
      message: "The source hostname or host-port claims changed. The override was left unchanged.",
      remediation: "Create a fresh worktree to pick up the source's current hostname and port claims.",
    });
  if (intent.copyLocal && !Bun.deepEquals(storedSettings, settings, true))
    return yield* new AppWorktreeError({
      reason: "worktree-recopy-conflict",
      path: join(root, localYaml),
      message: "The source settings differ from the worktree's override. It was left unchanged.",
      remediation: "Omit --copy-local to keep the override, or use a fresh worktree to copy the settings.",
    });
  return "keep" as const;
});

export const prepareWorktreeLocal = Effect.fnUntraced(function* (
  root: AbsolutePath,
  data: WorktreeLocalData,
  intent: WorktreeLocalIntent,
) {
  if ((yield* preflightWorktreeLocal(root, data, intent)) === "keep") return;
  const managed = yield* ManagedFileService;
  const file: ManagedFile = {
    id,
    owner,
    path: localYaml,
    base: root,
    mode: "file",
    format: "landofile",
    perms: "0600",
    onConflict: "fail",
    content: { kind: "structured", data },
  };
  const receipt = yield* managed.apply([file]).pipe(Effect.scoped);
  if (receipt.entries[0]?.action === "skip-adopted")
    return yield* new AppWorktreeError({
      reason: "local-file-conflict",
      path: join(root, localYaml),
      message: "The worktree already has a user-owned .lando.local.yml; it was left unchanged.",
      remediation: "Move the existing override aside, retry adoption, then reconcile your settings.",
    });
});

export const checkpointDatabaseNames = (
  source: AppPlanBase,
  stores: readonly CheckpointStore[],
  members: readonly Pick<CheckpointStore, "service" | "store">[],
): ReadonlyMap<string, string> => {
  const databases = new Map<string, string>();
  for (const { service, store } of members) {
    if (!stores.some((entry) => entry.kind === "sql" && entry.service === service && entry.store === store))
      continue;
    const database = source.services[service]?.connection?.creds.database;
    if (database !== undefined) databases.set(service, database);
  }
  return databases;
};

const seedMapping = (value: unknown) => {
  if (isLandofileReset(value)) return undefined;
  const replaced = isLandofileOverride(value);
  const mapping = replaced ? value.value : value === undefined ? {} : value;
  if (!isPlainRecord(mapping)) return undefined;
  return {
    mapping,
    replace: (updated: Record<string, unknown>) => (replaced ? override(updated) : updated),
  };
};

export const withWorktreeDatabases = (
  local: Record<string, unknown>,
  databases: ReadonlyMap<string, string>,
  sourceRoot?: string,
): Record<string, unknown> | AppWorktreeError => {
  if (databases.size === 0) return local;
  const conflict = (key: string) =>
    new AppWorktreeError({
      reason: "seed-local-settings-conflict",
      ...(sourceRoot === undefined ? {} : { path: join(sourceRoot, localYaml) }),
      message: `Cannot set the checkpoint database name: copied setting ${key} does not supply a mapping.`,
      remediation: "Use a mapping at this setting or retry without --copy-local.",
    });
  const services = seedMapping(local.services);
  if (services === undefined) return conflict("services");
  const seeded = new Map<string, ReturnType<typeof services.replace>>();
  for (const [name, database] of databases) {
    const service = seedMapping(Object.hasOwn(services.mapping, name) ? services.mapping[name] : undefined);
    if (service === undefined) return conflict(`services.${name}`);
    const creds = seedMapping(service.mapping.creds);
    if (creds === undefined) return conflict(`services.${name}.creds`);
    seeded.set(
      name,
      service.replace({
        ...service.mapping,
        creds: creds.replace({ ...creds.mapping, database: encodeExpressionLiteral(database) }),
      }),
    );
  }
  return { ...local, services: services.replace({ ...services.mapping, ...Object.fromEntries(seeded) }) };
};
