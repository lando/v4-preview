import { join, relative, sep } from "node:path";
import type { HostTreeProjectionEntry } from "@lando/data-mover/host-tree-copy-guard";
import type { AuthorClosure } from "@lando/landofile/author-dependency-closure";
import { isPathWithin } from "@lando/paths";
import { makeExclusionMatcher } from "@lando/paths/exclusion-matcher";
import { Schema } from "effect";
import { type ForkExcludeRule, RuleOrigin, describeForkExclude } from "./fork-policy.ts";

export const DEFAULT_SCRATCH_EXCLUDES = [
  ".git/",
  "node_modules/",
  "vendor/",
  ".lando/cache/",
  ".DS_Store",
] as const;

type Closure = Pick<AuthorClosure, "packages" | "files" | "links" | "edges">;
type Edge = Closure["edges"][number];
type LayoutOptions = {
  readonly appRoot: string;
  readonly destinationRoot: string;
  readonly explicitExcludes: readonly ForkExcludeRule[];
  readonly omittedLayers: readonly string[];
  readonly selectedFiles: readonly string[];
};

export class ScratchAuthorLayoutError extends Schema.TaggedError<ScratchAuthorLayoutError>()(
  "ScratchAuthorLayoutError",
  {
    reason: Schema.Literals(["excluded", "placement"]),
    message: Schema.String,
    remediation: Schema.String,
    path: Schema.String,
    rule: Schema.optionalKey(Schema.String),
    ruleOrigin: Schema.optionalKey(RuleOrigin),
    importer: Schema.optionalKey(Schema.String),
    specifier: Schema.optionalKey(Schema.String),
  },
) {}

const placementError = (path: string) =>
  new ScratchAuthorLayoutError({
    reason: "placement",
    message: `Cannot place '${path}' without changing how the Landofile resolves its imports.`,
    remediation: "Install the package where this app can resolve it locally, or change the import.",
    path,
  });

const omittedOverride = { pattern: "--no-local-overrides" } as const;

const excluded = (path: string, rule: ForkExcludeRule | typeof omittedOverride, edge?: Edge) => {
  const hasOrigin = "origin" in rule;
  const label = hasOrigin ? describeForkExclude(rule) : rule.pattern;
  return new ScratchAuthorLayoutError({
    reason: "excluded",
    message:
      edge === undefined
        ? `${label} removes '${path}', which the full TypeScript fork needs.`
        : `${label} removes '${path}', required by '${edge.importer}' (import '${edge.specifier}').`,
    remediation: "Remove or narrow the exclusion, or change the import, then retry.",
    path,
    rule: rule.pattern,
    ...(hasOrigin ? { ruleOrigin: rule.origin } : {}),
    ...(edge === undefined ? {} : { importer: edge.importer, specifier: edge.specifier }),
  });
};

const under = (root: string, path: string): string => {
  if (!isPathWithin(root, path)) throw placementError(path);
  return relative(root, path).split(sep).join("/");
};

const append = (parent: string, child: string): string => {
  if (child === "") return parent;
  if (
    child.split("/").some((part) => part === "" || part === "." || part === ".." || /[:\\\0]/u.test(part))
  ) {
    throw placementError(child);
  }
  return parent === "" ? child : `${parent}/${child}`;
};

const packageLocations = (options: LayoutOptions, packages: Closure["packages"]) => {
  const locations = new Map([[options.appRoot, ""]]);
  const external = new Set<Closure["packages"][number]>();
  for (const pkg of packages) {
    if (
      locations.has(pkg.root) ||
      isPathWithin(pkg.root, options.appRoot) ||
      isPathWithin(pkg.root, options.destinationRoot) ||
      isPathWithin(options.destinationRoot, pkg.root)
    )
      throw placementError(pkg.root);
    if (isPathWithin(options.appRoot, pkg.root)) locations.set(pkg.root, under(options.appRoot, pkg.root));
    else external.add(pkg);
  }
  // Each external package must have an alias owned by the app or by an already placed package.
  while (external.size > 0) {
    const before = external.size;
    for (const pkg of external) {
      for (const alias of pkg.aliases) {
        const parent = locations.get(alias.owner);
        if (parent === undefined) continue;
        locations.set(pkg.root, append(parent, alias.relative));
        external.delete(pkg);
        break;
      }
    }
    if (external.size === before) throw placementError([...external].map(({ root }) => root).join(", "));
  }
  return locations;
};

const containsRequiredInputs = (root: string, inputs: readonly string[]) => {
  const keep = new Set<string>();
  for (const input of inputs) {
    if (!isPathWithin(root, input)) continue;
    const segments = under(root, input).split("/");
    let path = "";
    for (const segment of segments) {
      path = append(path, segment);
      keep.add(path);
    }
  }
  return keep;
};

export const planForkAuthorProjection = (options: LayoutOptions, closure: Closure) => {
  const defaults = makeExclusionMatcher(DEFAULT_SCRATCH_EXCLUDES);
  const explicit = makeExclusionMatcher(options.explicitExcludes, ({ pattern }) => pattern);
  const omit = new Set(options.omittedLayers);
  const selected = new Set(options.selectedFiles);
  const protectedPath = (path: string) => selected.has(path);
  const ruleAt = (path: string, directory: boolean) =>
    omit.has(path) ? omittedOverride : explicit(path, directory);
  const positions = packageLocations(options, closure.packages);
  const roots = [...positions.keys()].sort((a, b) => b.length - a.length);
  const copiedRelative = (source: string) => {
    const root = roots.find((candidate) => isPathWithin(candidate, source));
    const parent = root === undefined ? undefined : positions.get(root);
    if (root === undefined || parent === undefined) throw placementError(source);
    return append(parent, under(root, source));
  };
  const check = (path: string, directory: boolean, edge?: Edge) => {
    const rule = protectedPath(path) ? undefined : ruleAt(path, directory);
    if (rule !== undefined) throw excluded(path, rule, edge);
  };
  const entries = new Map<string, HostTreeProjectionEntry>();
  const put = (entry: HostTreeProjectionEntry) => {
    if (entries.has(entry.destination)) throw placementError(entry.destination);
    entries.set(entry.destination, entry);
  };
  for (const pkg of closure.packages) {
    const destination = copiedRelative(pkg.root);
    const relevant = closure.edges.filter(({ target }) => isPathWithin(pkg.root, target));
    const aliases = new Set<string>([destination]);
    for (const alias of pkg.aliases) {
      const owner = positions.get(alias.owner);
      if (owner === undefined) throw placementError(alias.owner);
      const path = append(owner, alias.relative);
      check(path, true, relevant.find(({ specifier }) => path.endsWith(`/${specifier}`)) ?? relevant[0]);
      aliases.add(path);
    }
    check(destination, true, relevant[0]);
    const aliasPaths = [...aliases];
    for (const edge of relevant) {
      const leaf = under(pkg.root, edge.target);
      for (const alias of aliasPaths) check(append(alias, leaf), false, edge);
    }
    const required = containsRequiredInputs(
      pkg.root,
      relevant.map(({ target }) => target),
    );
    const blocked = (path: string, directory: boolean) =>
      path.split("/").includes("node_modules") ||
      (!directory && /\.node$/iu.test(path)) ||
      aliasPaths.some((alias) => ruleAt(append(alias, path), directory) !== undefined) ||
      (!required.has(path) && defaults(path, directory) !== undefined);
    put({
      kind: "tree",
      source: pkg.root,
      destination,
      excludeByName: (path) => blocked(path, false),
      filter: ({ relativePath, physicalRelativePath, kind }) => {
        const directory = kind === "directory" || kind === "directory-link";
        return (
          !entries.has(append(destination, relativePath)) &&
          !blocked(relativePath, directory) &&
          (physicalRelativePath === undefined || !blocked(physicalRelativePath, directory))
        );
      },
    });
    for (const path of aliases) {
      if (path === destination) continue;
      put({ kind: "link", target: destination, destination: path, directory: true });
    }
  }
  for (const edge of closure.edges) {
    check(copiedRelative(edge.target), false, edge);
  }
  for (const source of closure.files) {
    const destination = copiedRelative(source);
    check(
      destination,
      false,
      closure.edges.find(({ target }) => target === source),
    );
    if (
      !protectedPath(destination) &&
      defaults(destination, false) !== undefined &&
      !closure.packages.some(({ root }) => isPathWithin(root, source))
    ) {
      put({ kind: "file", source, destination });
    }
  }
  for (const link of closure.links) {
    const destination = under(options.appRoot, link.path);
    const target = copiedRelative(link.target);
    check(destination, link.directory);
    check(target, link.directory);
    put({ kind: "link", target, destination, directory: link.directory });
  }
  if (![...entries.keys()].some((destination) => destination.startsWith("node_modules/"))) {
    // Bun's default auto-install is enabled if no local node_modules exists.
    check("node_modules", true);
    put({ kind: "directory", destination: "node_modules" });
  }
  const managed = (path: string) => join(options.destinationRoot, copiedRelative(path));
  return {
    entries: [...entries.values()],
    copiedRelative,
    edges: closure.edges.map((edge) => ({
      ...edge,
      importer: managed(edge.importer),
      target: managed(edge.target),
    })),
  };
};
