import { join, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { type AuthorClosure, type AuthorRequest, DiscoveryRefusal } from "./author-closure-protocol.ts";

export const validateAuthorClosure = (request: AuthorRequest, closure: AuthorClosure): AuthorClosure => {
  const { appRoot } = request;
  const observations = new Map(closure.observations.map((observed) => [observed.path, observed]));
  const admitted = new Set([appRoot]);
  const aliases = new Set<string>();
  const reject = (path: string) => new DiscoveryRefusal({ reason: "layout", path });
  for (const pkg of closure.packages) {
    const representative = observations.get(pkg.root);
    if (
      admitted.has(pkg.root) ||
      isPathWithin(pkg.root, appRoot) ||
      representative?.kind !== "directory" ||
      representative.physical !== pkg.root ||
      (!isPathWithin(appRoot, pkg.root) &&
        observations.get(join(pkg.root, "package.json"))?.kind !== "file") ||
      pkg.aliases.length === 0
    ) {
      throw reject(pkg.root);
    }
    admitted.add(pkg.root);
  }
  const reachable = new Set([appRoot]);
  while (reachable.size < admitted.size) {
    const previous = reachable.size;
    for (const pkg of closure.packages) {
      if (pkg.aliases.some(({ owner }) => reachable.has(owner))) reachable.add(pkg.root);
    }
    if (previous === reachable.size) {
      throw reject(closure.packages.find(({ root }) => !reachable.has(root))?.root ?? appRoot);
    }
  }
  for (const { root, aliases: placements } of closure.packages) {
    for (const alias of placements) {
      const slot = resolve(alias.owner, alias.relative);
      const observed = observations.get(slot);
      if (
        !admitted.has(alias.owner) ||
        alias.owner === root ||
        !isPathWithin(alias.owner, slot) ||
        aliases.has(slot) ||
        observed?.physical !== root ||
        !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/u.test(alias.relative)
      ) {
        throw reject(slot);
      }
      aliases.add(slot);
    }
  }
  const owns = (path: string) => [...admitted].some((root) => isPathWithin(root, path));
  const isPhysicalFile = (path: string) =>
    observations.get(path)?.physical === path && observations.get(path)?.kind === "file";
  for (const file of closure.files) {
    if (!isPathWithin(appRoot, file) || !isPhysicalFile(file)) throw reject(file);
  }
  for (const link of closure.links) {
    const observed = observations.get(link.path);
    if (
      !isPathWithin(appRoot, link.path) ||
      !isPathWithin(appRoot, link.target) ||
      observed?.kind !== "link" ||
      observed.physical !== link.target ||
      observations.get(link.target)?.kind !== (link.directory ? "directory" : "file")
    ) {
      throw reject(link.path);
    }
  }
  for (const edge of closure.edges) {
    if (!owns(edge.importer) || !isPhysicalFile(edge.importer)) throw reject(edge.importer);
    if (!owns(edge.target) || !isPhysicalFile(edge.target)) throw reject(edge.target);
  }
  for (const layer of request.tsLayers) {
    const lexical = resolve(appRoot, layer);
    const physical = observations.get(lexical)?.physical;
    if (physical === undefined || !isPathWithin(appRoot, physical) || !isPhysicalFile(physical)) {
      throw reject(lexical);
    }
  }
  return closure;
};
