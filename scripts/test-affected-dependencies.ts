import { relative, resolve } from "node:path";
import type { WorkspacePackage } from "./boundary/graph.ts";
import { norm } from "./test-affected-sources.ts";

type Fields = Readonly<Record<string, unknown>>;
type Workspaces = ReadonlyMap<string, Fields>;

const record = (value: unknown): Fields | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;

export const changedFields = (before: Fields, after: Fields): ReadonlySet<string> =>
  new Set(
    [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
    ),
  );

const packageName = /^(?:@[^/]+\/)?[^/]+$/u;
const runtimeFields = ["dependencies", "optionalDependencies", "peerDependencies"];
const dependencyFields = [...runtimeFields, "devDependencies"];

export const dependencyChange = (fields: ReadonlySet<string>) =>
  fields.size > 0 && [...fields].every((field) => field === "dependencies" || field === "devDependencies");

const dependencies = (entry: Fields, includeDev: boolean) => {
  const names = new Set<string>();
  for (const field of includeDev ? dependencyFields : runtimeFields) {
    if (!Object.hasOwn(entry, field)) continue;
    const list = record(entry[field]);
    if (!list || Object.values(list).some((value) => typeof value !== "string")) return undefined;
    for (const name of Object.keys(list)) {
      if (!packageName.test(name)) return undefined;
      names.add(name);
    }
  }
  return names;
};

// Bun's package keys are placement paths, e.g. @scope/parent/child/@scope/leaf.
// Walk up by package name, never treating the scope as a separate parent.
const placement = (packages: Fields, parent: string, name: string) => {
  let prefix = parent;
  while (prefix) {
    const key = `${prefix}/${name}`;
    if (Object.hasOwn(packages, key)) return key;
    prefix = prefix.replace(/(?:^|\/)(?:@[^/]+\/)?[^/]+$/u, "");
  }
  return Object.hasOwn(packages, name) ? name : undefined;
};

export interface DependencyOwners {
  readonly tests: Set<string>;
  readonly runtime: Set<string>;
}

interface Snapshot {
  readonly workspaces: Workspaces;
  readonly packages?: Fields;
}

/** Each test workspace sees its own dev dependencies, but only runtime edges beyond the first hop. */
const consumers = (
  snapshot: Snapshot,
  runtimeChanges: ReadonlySet<string>,
  packageChanges: ReadonlySet<string>,
  affected: DependencyOwners,
): boolean => {
  const { workspaces, packages } = snapshot;
  const byName = new Map<string, { path: string; entry: Fields }>();
  for (const [path, entry] of workspaces) {
    if (!path) continue; // The root can share a name with a workspace.
    if (typeof entry.name !== "string" || !packageName.test(entry.name) || byName.has(entry.name))
      return false;
    byName.set(entry.name, { path, entry });
  }
  const observed = new Set<string>();
  for (const [path, entry] of workspaces) {
    const queue = [{ parent: path ? String(entry.name) : "", entry, includeDev: true, runtime: true }];
    const seen = new Set<string>();
    for (const current of queue) {
      const names = dependencies(current.entry, current.includeDev);
      if (!names) return false;
      for (const name of names) {
        const key = packages ? placement(packages, current.parent, name) : name;
        if (!key) {
          if (
            Object.hasOwn(record(current.entry.dependencies) ?? {}, name) ||
            (current.includeDev && Object.hasOwn(record(current.entry.devDependencies) ?? {}, name))
          )
            return false;
          continue;
        }
        const runtime =
          current.runtime &&
          (!current.includeDev ||
            runtimeFields.some((field) => Object.hasOwn(record(entry[field]) ?? {}, name)));
        const visit = `${runtime}:${key}`;
        if (seen.has(visit)) continue;
        seen.add(visit);
        const linked = byName.get(key);
        if (linked !== undefined) {
          if (runtimeChanges.has(linked.path)) {
            affected.tests.add(path);
            if (runtime) affected.runtime.add(path);
          }
          queue.push({ parent: key, entry: linked.entry, includeDev: false, runtime });
          continue;
        }
        if (!packages) continue;
        const tuple = packages[key];
        const metadata = Array.isArray(tuple) && record(tuple[2]);
        if (!metadata) return false;
        if (packageChanges.has(key)) {
          observed.add(key);
          affected.tests.add(path);
          if (runtime) affected.runtime.add(path);
        }
        queue.push({ parent: key, entry: metadata, includeDev: false, runtime });
      }
    }
  }
  return [...packageChanges].every((key) => !packages || !Object.hasOwn(packages, key) || observed.has(key));
};

export const manifestConsumers = async (
  root: string,
  packages: ReadonlyMap<string, WorkspacePackage>,
  path: string,
  fields: ReadonlySet<string>,
) => {
  const owner = path.slice(0, -"/package.json".length);
  const affected: DependencyOwners = {
    tests: new Set([owner]),
    runtime: new Set(fields.has("dependencies") ? [owner] : []),
  };
  const workspaces = new Map<string, Fields>();
  for (const entry of packages.values()) {
    const value = record(await Bun.file(resolve(entry.directory, "package.json")).json());
    if (!value || !dependencies(value, true)) return undefined;
    workspaces.set(norm(relative(root, entry.directory)), value);
  }
  if (!workspaces.has(owner)) return undefined;
  if (fields.has("dependencies") && !consumers({ workspaces }, new Set([owner]), new Set(), affected))
    return undefined;
  return affected;
};

// Only Bun v1 registry entries have this layout. Links to workspaces are
// checked separately, so a link retarget or a new tuple format stays broad.
const registryEntry = (tuple: unknown) =>
  Array.isArray(tuple) &&
  tuple.length === 4 &&
  typeof tuple[0] === "string" &&
  typeof tuple[1] === "string" &&
  record(tuple[2]) !== undefined &&
  typeof tuple[3] === "string";

const parseLock = (text: string | undefined, expected: ReadonlyMap<string, string>) => {
  if (text === undefined) return undefined;
  let lock: Fields | undefined;
  try {
    lock = record(Bun.JSONC.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const entries = record(lock?.workspaces);
  const packages = record(lock?.packages);
  if (!entries || !packages || lock?.lockfileVersion !== 1) return undefined;
  if (!Object.hasOwn(entries, "") || Object.keys(entries).length !== expected.size + 1) return undefined;
  const workspaces = new Map<string, Fields>();
  for (const [path, value] of Object.entries(entries)) {
    const entry = record(value);
    if (!entry || !dependencies(entry, true)) return undefined;
    if (path) {
      const name = expected.get(path);
      if (!name || name !== entry.name) return undefined;
      const link = packages[name];
      if (!Array.isArray(link) || link.length !== 1 || link[0] !== `${name}@workspace:${path}`)
        return undefined;
    }
    workspaces.set(path, entry);
  }
  return { lock, workspaces, packages };
};

export const lockConsumers = (
  base: string | undefined,
  current: string | undefined,
  expected: ReadonlyMap<string, string>,
) => {
  const before = parseLock(base, expected);
  const after = parseLock(current, expected);
  if (
    !before ||
    !after ||
    [...changedFields(before.lock, after.lock)].some((key) => key !== "workspaces" && key !== "packages")
  )
    return undefined;

  const affected: DependencyOwners = { tests: new Set(), runtime: new Set() };
  const runtime = new Set<string>();
  for (const [path, entry] of before.workspaces) {
    const next = after.workspaces.get(path);
    if (!next) return undefined;
    const fields = changedFields(entry, next);
    if (!fields.size) continue;
    if (!dependencyChange(fields)) return undefined;
    affected.tests.add(path);
    if (fields.has("dependencies")) {
      runtime.add(path);
      affected.runtime.add(path);
    }
  }
  const changed = changedFields(before.packages, after.packages);
  for (const snapshot of [before, after]) {
    for (const key of changed) {
      const tuple = snapshot.packages[key];
      if (tuple !== undefined && !registryEntry(tuple)) return undefined;
    }
    if (!consumers(snapshot, runtime, changed, affected)) return undefined;
  }
  return affected.tests.has("") ? undefined : affected;
};
