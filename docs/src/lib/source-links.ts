import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { slug } from "github-slugger";
import type { Definition, Link, LinkReference, Root } from "mdast";
import { glob } from "tinyglobby";
import type { Node, Parent } from "unist";
import { parse as parseYaml } from "yaml";
import { REPOSITORY_URL } from "./repository.ts";

export const docsPatterns = [
  "reference/**/*.mdx",
  "contributing/*.md",
  "telemetry/*.md",
  "*.md",
  "guides/**/*.mdx",
  "!src/**",
  "!dist/**",
  "!node_modules/**",
  "!.astro/**",
] as const;

export const catalogReadmePatterns = ["recipes/*/README.mdx", "templates/*/README.mdx"] as const;
export const catalogReadmePageId = (entry: string): string => entry.replace(/\/README\.mdx$/, "");

export type SourceLinkInventory = {
  readonly repoRoot: string;
  readonly base: string;
  readonly site?: string;
  readonly pages: ReadonlyMap<string, string>;
  readonly files: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
  readonly schemas: ReadonlyMap<string, string>;
};

const slash = (path: string): string => path.split(sep).join("/");
const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");
const sitePath = (base: string, path: string): string => `${base}${path.replace(/^\/+/, "")}`;

// Matches Astro glob's default ID: frontmatter slug, otherwise slugified path segments.
export const docsPageId = (entry: string, data: Record<string, unknown>): string =>
  data.slug
    ? String(data.slug)
    : entry
        .replace(/\.[^.]+$/, "")
        .split("/")
        .map((part) => slug(part))
        .join("/")
        .replace(/\/index$/, "");

const createSourcePageInventory = async (
  root: string,
  skipInvalidFrontmatter: boolean,
): Promise<ReadonlyMap<string, string>> => {
  const docsRoot = resolve(root, "docs");
  const pages = new Map<string, string>();
  for (const entry of await glob([...docsPatterns], {
    cwd: docsRoot,
    followSymbolicLinks: false,
    expandDirectories: false,
  })) {
    const path = resolve(docsRoot, entry);
    if (!within(root, await realpath(path))) continue;
    const source = await readFile(path, "utf8");
    const frontmatter = /^\uFEFF?---[\t ]*\r?\n([\s\S]*?)\r?\n---[\t ]*(?:\r?\n|$)/.exec(source)?.[1];
    let data: unknown;
    try {
      data = frontmatter === undefined ? {} : parseYaml(frontmatter);
    } catch (error) {
      if (skipInvalidFrontmatter) continue;
      throw error;
    }
    const metadata = typeof data === "object" && data !== null && !Array.isArray(data) ? data : {};
    pages.set(path, docsPageId(slash(entry), metadata as Record<string, unknown>));
  }
  for (const entry of await glob([...catalogReadmePatterns], {
    cwd: root,
    followSymbolicLinks: false,
    expandDirectories: false,
  })) {
    const path = resolve(root, entry);
    if (within(root, await realpath(path))) pages.set(path, catalogReadmePageId(slash(entry)));
  }

  return pages;
};

export const createSourceLinkInventory = async (
  repoRoot: string,
  base: string,
  site?: string,
  options: { readonly skipInvalidFrontmatter?: boolean } = {},
): Promise<SourceLinkInventory> => {
  const root = await realpath(repoRoot);
  const pages = await createSourcePageInventory(root, options.skipInvalidFrontmatter ?? false);
  // Only Git-tracked repository paths have a meaningful blob/tree destination.
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  const files = new Set<string>();
  const directories = new Set<string>();
  for (const entry of tracked.split("\0").filter(Boolean)) {
    const path = resolve(root, entry);
    if (!within(root, path)) continue;
    try {
      if (!within(root, await realpath(path))) continue;
    } catch {
      continue;
    }
    files.add(path);
    for (let parent = dirname(path); parent !== root && within(root, parent); parent = dirname(parent))
      directories.add(parent);
  }
  const schemas = new Map<string, string>();
  // These are generated before docs:build. Never link ignored build products to GitHub.
  const schemaEntries = await readdir(resolve(root, "dist/schemas"), { withFileTypes: true }).catch(
    (error: unknown) => {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
        return [];
      throw error;
    },
  );
  for (const entry of schemaEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const source = resolve(root, "dist/schemas", entry.name);
    if (!within(root, await realpath(source))) throw new Error(`Schema source escapes repository: ${source}`);
    schemas.set(source, `schemas/${entry.name}`);
  }
  return {
    repoRoot: root,
    base: `/${base.split("/").filter(Boolean).join("/")}/`.replace(/\/+/g, "/"),
    ...(site === undefined ? {} : { site }),
    pages,
    files,
    directories,
    schemas,
  };
};

export const configuredSiteOrigins = (site: string | undefined): ReadonlySet<string> => {
  const origins = new Set<string>();
  if (site) {
    const configured = new URL(site);
    if (!["http:", "https:"].includes(configured.protocol))
      throw new Error("Docs site must use HTTP or HTTPS.");
    // Default sites use the standard HTTP/HTTPS ports. Explicit non-default sites keep their port.
    const ports = configured.port ? [configured.port] : ["80", "443"];
    for (const protocol of ["http:", "https:"]) {
      for (const port of ports) {
        const alias = new URL(configured);
        alias.protocol = protocol;
        alias.port = port;
        origins.add(alias.origin);
      }
    }
  }
  return origins;
};

export type SourceLinkResolution =
  | { readonly kind: "other"; readonly url: string }
  | { readonly kind: "repository" | "missing"; readonly url: string; readonly sourcePath: string }
  | {
      readonly kind: "page";
      readonly url: string;
      readonly sourcePath: string;
      readonly sourceUrl: string;
      readonly authoredAsSource: boolean;
    };

const pageRoute = (id: string): string => (id === "index" ? "" : id.replace(/^\/+|\/+$/g, ""));
const pageMatch = (pathname: string, inventory: SourceLinkInventory): string | undefined => {
  const path = pathname.startsWith(inventory.base) ? pathname.slice(inventory.base.length) : pathname;
  const route = path.replace(/^\/+|\/+$/g, "");
  let match: string | undefined;
  for (const [source, id] of inventory.pages) {
    if (pageRoute(id) !== route) continue;
    if (match !== undefined) return undefined;
    match = source;
  }
  return match;
};

const describePage = (
  url: string,
  sourceFile: string,
  sourcePath: string,
  suffix: string,
  authoredAsSource: boolean,
): SourceLinkResolution => {
  const path = slash(relative(dirname(resolve(sourceFile)), sourcePath));
  return {
    kind: "page",
    url,
    sourcePath,
    authoredAsSource,
    sourceUrl: `${encodePath(path.startsWith(".") ? path : `./${path}`)}${suffix}`,
  };
};
const describeBrowserLink = (
  url: string,
  browserUrl: URL,
  sourceFile: string,
  inventory: SourceLinkInventory,
): SourceLinkResolution => {
  let path: string;
  try {
    path = decodeURIComponent(browserUrl.pathname);
  } catch {
    return { kind: "other", url };
  }
  const match = pageMatch(path, inventory);
  return match !== undefined
    ? describePage(url, sourceFile, match, `${browserUrl.search}${browserUrl.hash}`, false)
    : { kind: "other", url };
};

export const describeSourceLink = (
  url: string,
  sourceFile: string,
  inventory: SourceLinkInventory,
): SourceLinkResolution => {
  const other: SourceLinkResolution = { kind: "other", url };
  if (url === "" || /^[#?]/.test(url)) return other;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) {
    if (inventory.site === undefined) return other;
    try {
      const absolute = new URL(url, inventory.site);
      if (!configuredSiteOrigins(inventory.site).has(absolute.origin)) return other;
      return describeBrowserLink(url, absolute, sourceFile, inventory);
    } catch {
      return other;
    }
  }
  const split = url.search(/[?#]/);
  const pathname = split < 0 ? url : url.slice(0, split);
  const suffix = split < 0 ? "" : url.slice(split);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return other;
  }
  const { repoRoot, base, pages, files, directories, schemas } = inventory;
  if (decoded.startsWith("/")) {
    const alreadyBased = base !== "/" && decoded.startsWith(base);
    const route = decoded.replace(/^\/+|\/+$/g, "");
    const knownRoute = [...pages.values()].some((id) => pageRoute(id) === route);
    const rendered =
      alreadyBased || !knownRoute ? url : `${sitePath(base, route)}${route === "" ? "" : "/"}${suffix}`;
    const match = pageMatch(decoded, inventory);
    return match !== undefined
      ? describePage(rendered, sourceFile, match, suffix, false)
      : { kind: "other", url: rendered };
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return other;
  const source = resolve(sourceFile);
  if (!within(repoRoot, source)) return other;
  const target = resolve(dirname(source), decoded);
  if (!within(repoRoot, target)) return other;
  const page = pages.get(target);
  if (page !== undefined) {
    const route = pageRoute(page);
    return describePage(
      `${sitePath(base, encodePath(route))}${route === "" ? "" : "/"}${suffix}`,
      source,
      target,
      suffix,
      /\.mdx?$/.test(decoded),
    );
  }
  const schema = schemas.get(target);
  if (schema !== undefined) return { kind: "other", url: `${sitePath(base, encodePath(schema))}${suffix}` };
  if (files.has(target) || directories.has(target)) {
    const kind = files.has(target) ? "blob" : "tree";
    return {
      kind: "repository",
      sourcePath: target,
      url: `${REPOSITORY_URL}/${kind}/main/${encodePath(slash(relative(repoRoot, target)))}${suffix}`,
    };
  }
  if (decoded.endsWith(".mdx")) return { kind: "missing", url, sourcePath: target };
  const sourceId = pages.get(source);
  if (sourceId === undefined) return other;
  try {
    const browserBase = new URL(`https://docs.invalid${sitePath(base, encodePath(pageRoute(sourceId)))}/`);
    const browserUrl = new URL(url, browserBase);
    if (browserUrl.origin !== browserBase.origin) return other;
    return describeBrowserLink(url, browserUrl, source, inventory);
  } catch {
    return other;
  }
};

export const resolveSourceLink = (url: string, sourceFile: string, inventory: SourceLinkInventory): string =>
  describeSourceLink(url, sourceFile, inventory).url;

export const sourceLinkNodes = (root: Root): readonly (Link | Definition)[] => {
  const walk = (node: Node, visit: (node: Node) => void): void => {
    visit(node);
    if ("children" in node && Array.isArray(node.children))
      for (const child of (node as Parent).children) walk(child, visit);
  };
  const references = new Set<string>();
  walk(root, (node) => {
    if (node.type === "linkReference") references.add((node as LinkReference).identifier);
  });
  const links: (Link | Definition)[] = [];
  walk(root, (node) => {
    if (
      node.type === "link" ||
      (node.type === "definition" && references.has((node as Definition).identifier))
    )
      links.push(node as Link | Definition);
  });
  return links;
};

export const publishSchemaAssets = async (inventory: SourceLinkInventory, output: string): Promise<void> => {
  for (const [source, asset] of inventory.schemas) {
    const destination = resolve(output, asset);
    if (!within(output, destination)) throw new Error(`Schema asset escapes output: ${asset}`);
    await mkdir(dirname(destination), { recursive: true });
    // The two existing editor schemas keep their own URLs and bytes.
    if (asset === "schemas/landofile.schema.json" || asset === "schemas/global-config.schema.json") {
      throw new Error(`Generated schema collides with editor schema: ${asset}`);
    }
    await copyFile(source, destination);
  }
};
