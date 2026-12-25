import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { authorFileStat, canonicalAuthorPath } from "./author-closure-observations.ts";
import { type AuthorEdge, DiscoveryRefusal, isPortableAuthorPath } from "./author-closure-protocol.ts";
import { type AuthorLayout, authorParents, portableRelative } from "./author-dependency-layout.ts";
import { isRelativeAuthorImport } from "./author-imports.ts";

type LookupEdge = Pick<AuthorEdge, "importer" | "specifier">;
type PackageSlot = { readonly owner: string; readonly relative: string; readonly root: string };

const packageName = (specifier: string): string | undefined => {
  const segments = specifier.split("/");
  const name = segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  return (!name.startsWith("@") || name.includes("/")) &&
    isPortableAuthorPath(specifier) &&
    !specifier.startsWith("#") &&
    !specifier.includes(":")
    ? name
    : undefined;
};

export const moduleScope = (layout: AuthorLayout, path: string, by: LookupEdge): string | undefined => {
  const owner = layout.owner(path);
  let manifest: string | undefined;
  for (const dir of authorParents(owner, dirname(path))) {
    layout.sourcePath(owner, dir, by);
    if (manifest === undefined) manifest = layout.manifest(dir, by);
  }
  return manifest;
};

export const prepareLookup = (layout: AuthorLayout, edge: LookupEdge): PackageSlot | undefined => {
  const importerOwner = layout.owner(edge.importer);
  if (isRelativeAuthorImport(edge.specifier)) {
    const base = resolve(dirname(edge.importer), edge.specifier);
    if (!isPathWithin(importerOwner, base))
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: base });
    layout.allow(base, edge, { directory: authorFileStat(base)?.isDirectory() === true });
    return undefined;
  }
  if (isAbsolute(edge.specifier)) throw new DiscoveryRefusal({ ...edge, reason: "layout" });
  const name = packageName(edge.specifier);
  if (name === undefined) return undefined;
  const searchRoot = isPathWithin(layout.appRoot, edge.importer) ? layout.appRoot : importerOwner;
  for (const dir of authorParents(searchRoot, dirname(edge.importer))) {
    if (basename(dir) === "node_modules") continue;
    const alias = join(dir, "node_modules", name);
    const entry = authorFileStat(alias);
    if (entry === undefined) continue;
    const owner = layout.owner(alias);
    // A reached package may import its own name through an alias outside its physical directory.
    // Alias ownership is the lookup slot's containing directory, not the package root itself.
    const parent = dirname(alias);
    const slotOwner = layout.owner(parent);
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    layout.allow(alias, edge, { directory: true });
    layout.sourcePath(slotOwner, parent, edge);
    if (canonicalAuthorPath(parent) !== parent) {
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: alias });
    }
    const observed = layout.observe(alias);
    if (observed === undefined) throw new DiscoveryRefusal({ ...edge, reason: "changed", path: alias });
    const root = observed.physical;
    if (root === layout.appRoot || isPathWithin(root, slotOwner)) {
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: alias });
    }
    if (root !== alias && !entry.isSymbolicLink()) {
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: alias });
    }
    layout.allow(root, edge, { directory: true });
    const file = join(root, "package.json");
    if (authorFileStat(file) !== undefined) {
      layout.allow(join(alias, "package.json"), edge);
      layout.allow(file, edge);
    }
    const manifest = layout.observe(file);
    if (
      layout.observe(root)?.kind !== "directory" ||
      (manifest === undefined ? !isPathWithin(layout.appRoot, root) : manifest.kind !== "file")
    ) {
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: file });
    }
    if (owner !== slotOwner && owner !== root) {
      throw new DiscoveryRefusal({ ...edge, reason: "layout", path: alias });
    }
    return { owner: slotOwner, relative: portableRelative(slotOwner, alias), root };
  }
  return undefined;
};

export const admitLookup = (
  layout: AuthorLayout,
  edge: AuthorEdge,
  lookup: { readonly slot: PackageSlot | undefined; readonly localPackageReference: boolean },
): void => {
  const { slot, localPackageReference } = lookup;
  const importerOwner = layout.owner(edge.importer);
  if (isRelativeAuthorImport(edge.specifier)) {
    layout.relativePath(edge);
    return;
  }
  if (localPackageReference && isPathWithin(importerOwner, edge.target)) return;
  if (slot !== undefined && isPathWithin(slot.root, edge.target)) {
    layout.addPackage(slot.root, { owner: slot.owner, relative: slot.relative }, edge);
    return;
  }
  throw new DiscoveryRefusal({
    importer: edge.importer,
    specifier: edge.specifier,
    reason: "layout",
    path: edge.target,
  });
};
