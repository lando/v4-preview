import { dirname, join, relative, resolve, sep } from "node:path";
import { isPathWithin } from "@lando/paths";
import { makeExclusionMatcher } from "@lando/paths/exclusion-matcher";
import { authorFileStat, observeAuthorPath } from "./author-closure-observations.ts";
import {
  type AuthorClosure,
  type AuthorEdge,
  type AuthorRequest,
  DiscoveryRefusal,
  type Observation,
  type Refusal,
  checkAuthorLimit,
  isPortableAuthorPath,
} from "./author-closure-protocol.ts";

type RequiredBy = Pick<Refusal, "importer" | "specifier">;
type PackageAlias = AuthorClosure["packages"][number]["aliases"][number];

export const portableRelative = (root: string, path: string): string =>
  relative(root, path).split(sep).join("/");

export const authorParents = function* (root: string, path: string): Generator<string> {
  let current = path;
  for (let depth = 1; isPathWithin(root, current); depth++) {
    checkAuthorLimit("traversal levels", depth, { path });
    yield current;
    if (current === root) return;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
};

const relativeCandidates = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs", ".mts", ".cts", ".cjs", ".json"];

export class AuthorLayout {
  readonly packages = new Map<string, PackageAlias[]>();
  readonly files = new Set<string>();
  readonly links = new Map<string, AuthorClosure["links"][number]>();
  readonly observations = new Map<string, Observation>();
  readonly #matches: ReturnType<typeof makeExclusionMatcher>;
  readonly #omitted: ReadonlySet<string>;
  #aliasCount = 0;
  #observationBytes = 0;

  constructor(
    readonly appRoot: string,
    request: Pick<AuthorRequest, "explicitExcludes" | "omittedLayers">,
  ) {
    this.#matches = makeExclusionMatcher(request.explicitExcludes);
    this.#omitted = new Set(request.omittedLayers);
  }

  owner(path: string): string {
    let containing = this.appRoot;
    for (const root of this.packages.keys()) {
      if (isPathWithin(root, path) && (!isPathWithin(containing, path) || root.length > containing.length)) {
        containing = root;
      }
    }
    return containing;
  }

  *#logicalPaths(owner: string, path: string, seen: ReadonlySet<string> = new Set()): Generator<string> {
    if (isPathWithin(this.appRoot, path)) yield portableRelative(this.appRoot, path);
    if (seen.has(owner)) return;
    checkAuthorLimit("traversal levels", seen.size + 1, { path });
    const prefix = portableRelative(owner, path);
    const next = new Set([...seen, owner]);
    for (const alias of this.packages.get(owner) ?? []) {
      yield* this.#logicalPaths(alias.owner, resolve(alias.owner, alias.relative, prefix), next);
    }
  }

  allow(
    path: string,
    by: RequiredBy,
    options: { readonly directory?: boolean; readonly selected?: boolean } = {},
  ) {
    const owner = this.owner(path);
    let coordinates = 0;
    for (const coordinate of this.#logicalPaths(owner, path)) {
      checkAuthorLimit("aliases", ++coordinates, { ...by, path });
      if (coordinate === "") continue;
      if (!isPortableAuthorPath(coordinate)) throw new DiscoveryRefusal({ ...by, reason: "layout", path });
      if (this.#omitted.has(coordinate)) throw new DiscoveryRefusal({ ...by, reason: "omitted", path });
      const rule =
        options.selected === true ? undefined : this.#matches(coordinate, options.directory ?? false);
      if (rule !== undefined) throw new DiscoveryRefusal({ ...by, reason: "excluded", path, rule });
    }
  }

  observe(path: string): Observation | undefined {
    const previous = this.observations.get(path);
    if (previous !== undefined) return previous;
    const observed = observeAuthorPath(path);
    if (observed !== undefined) {
      // Charge as we discover, before accumulating more than a reply can hold.
      this.#observationBytes += Buffer.byteLength(JSON.stringify(observed)) + 1;
      checkAuthorLimit("protocol bytes", this.#observationBytes, { path });
      this.observations.set(path, observed);
    }
    return observed;
  }

  sourcePath(
    root: string,
    path: string,
    required: RequiredBy & { readonly selected?: boolean },
  ): Observation {
    const { selected, ...by } = required;
    const reject = (path: string) => new DiscoveryRefusal({ ...by, reason: "layout", path });
    if (!isPathWithin(root, path)) throw reject(path);
    const parents = [...authorParents(root, path)].reverse();
    for (const candidate of parents) {
      const observed = this.observe(candidate);
      if (observed === undefined || !isPathWithin(root, observed.physical)) throw reject(candidate);
      const target = observed.kind === "link" ? this.observe(observed.physical) : observed;
      if (target === undefined) throw reject(candidate);
      const directory = target.kind === "directory";
      this.allow(candidate, by, { directory, selected: selected === true && candidate === path });
      this.allow(target.physical, by, {
        directory,
        selected: selected === true && target.physical === path,
      });
      if (observed.kind === "link" && isPathWithin(this.appRoot, observed.physical)) {
        this.links.set(candidate, { path: candidate, target: observed.physical, directory });
      }
    }
    const observed = this.observations.get(path);
    if (observed === undefined) throw reject(path);
    return observed;
  }

  addFile(path: string, by: RequiredBy, selected = false): Observation {
    const owner = this.owner(path);
    const observed = this.sourcePath(owner, path, { ...by, selected });
    if (observed.kind !== "file" || observed.physical !== path) {
      throw new DiscoveryRefusal({ ...by, reason: "layout", path });
    }
    if (owner === this.appRoot) this.files.add(path);
    return observed;
  }

  relativePath(edge: AuthorEdge): void {
    const owner = this.owner(edge.importer);
    const base = resolve(dirname(edge.importer), edge.specifier);
    const alternatives = [
      base,
      base.replace(/\.(?:js|jsx|mjs|cjs)$/u, (extension) => extension.replace("j", "t")),
    ];
    for (const lexical of new Set(
      alternatives.flatMap((stem) => relativeCandidates.map((ext) => stem + ext)),
    )) {
      if (!isPathWithin(owner, lexical)) continue;
      const stat = authorFileStat(lexical);
      if (stat === undefined) continue;
      const candidate = this.observe(lexical);
      if (candidate === undefined) continue;
      if (candidate.physical === edge.target || isPathWithin(candidate.physical, edge.target)) {
        this.sourcePath(owner, lexical, edge);
        if (candidate.physical !== edge.target) this.manifest(candidate.physical, edge);
        return;
      }
    }
    throw new DiscoveryRefusal({ ...edge, reason: "layout", path: edge.target });
  }

  manifest(dir: string, by: RequiredBy): string | undefined {
    const path = join(dir, "package.json");
    if (authorFileStat(path) === undefined) return undefined;
    this.addFile(path, by);
    return path;
  }

  addPackage(root: string, alias: PackageAlias, by: RequiredBy): void {
    const aliases = this.packages.get(root) ?? [];
    if (aliases.some((previous) => previous.owner === alias.owner && previous.relative === alias.relative)) {
      return;
    }
    checkAuthorLimit("aliases", ++this.#aliasCount, { ...by, path: root });
    this.packages.set(root, [...aliases, alias]);
    checkAuthorLimit("packages", this.packages.size, { ...by, path: root });
  }
}
