import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";

import { isPathWithin } from "@lando/paths";
import { PluginManifestError } from "@lando/sdk/errors";

export interface PackageJson {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly type?: unknown;
  readonly exports?: unknown;
  readonly landoPlugin?: unknown;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly publishConfig?: unknown;
}

export interface ExportEntry {
  readonly key: string;
  readonly source: string;
  readonly js: string;
  readonly dts: string;
}

export const declarationTsconfigContents = async (
  pluginRoot: string,
  entries: ReadonlyArray<{ readonly source: string }>,
  outputDirectory: string,
): Promise<string> => {
  const hasBaseTsconfig = await stat(join(pluginRoot, "tsconfig.json")).then(
    (entry) => entry.isFile(),
    () => false,
  );
  const config = {
    ...(hasBaseTsconfig ? { extends: "./tsconfig.json" } : {}),
    compilerOptions: {
      composite: false,
      incremental: false,
      declaration: true,
      emitDeclarationOnly: true,
      outDir: outputDirectory,
      declarationDir: outputDirectory,
      outFile: null,
      rootDir: declarationRootDir(entries),
      noEmit: false,
    },
    include: entries.map((entry) => entry.source),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
};

export const commandError = (message: string, remediation: string): PluginManifestError =>
  new PluginManifestError({ message, issues: [{ path: [], message: remediation }], remediation });

export const readPackageJson = async (pluginRoot: string): Promise<PackageJson> => {
  const raw = await readFile(join(pluginRoot, "package.json"), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw commandError(`package.json in ${pluginRoot} is not valid JSON.`, String(cause));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw commandError(
      `package.json in ${pluginRoot} must be a JSON object.`,
      "Use an npm package.json object.",
    );
  }
  return parsed as PackageJson;
};

const exportSource = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Readonly<Record<string, unknown>>;
  const candidate = record.import ?? record.default;
  return typeof candidate === "string" ? candidate : undefined;
};

const normalizeEntrypoint = (pluginRoot: string, source: string): string => {
  const absolute = resolve(pluginRoot, source);
  const rel = relative(pluginRoot, absolute);
  if (!isPathWithin(pluginRoot, absolute) || resolve(pluginRoot, rel) !== absolute) {
    throw commandError(
      `Plugin export ${source} escapes its package directory.`,
      "Keep package.json#exports entries inside the plugin package root.",
    );
  }
  return `./${rel.replace(/\\/g, "/")}`;
};

const withoutDotPrefix = (path: string): string => path.replace(/^\.\//, "");

const distNamesForSource = (
  source: string,
  rootDir: string,
): { readonly js: string; readonly dts: string } => {
  const sourcePath = withoutDotPrefix(source);
  const rootPath = withoutDotPrefix(rootDir);
  const relativeSource = rootPath === "." ? sourcePath : relative(rootPath, sourcePath).replace(/\\/g, "/");
  const extension = extname(relativeSource);
  const withoutExtension = relativeSource.slice(0, relativeSource.length - extension.length);
  return { js: `./${withoutExtension}.js`, dts: `./${withoutExtension}.d.ts` };
};

const commonSourceRoot = (sources: ReadonlyArray<string>): string => {
  const sourceDirs = sources.map((source) => dirname(withoutDotPrefix(source)).replace(/\\/g, "/"));
  const [first] = sourceDirs;
  if (first === undefined) return ".";
  const common = first.split("/");
  for (const dir of sourceDirs.slice(1)) {
    const parts = dir.split("/");
    while (common.length > 0 && parts.slice(0, common.length).join("/") !== common.join("/")) common.pop();
  }
  return common.length === 0 || common.join("/") === "." ? "." : `./${common.join("/")}`;
};

export const declarationRootDir = (entries: ReadonlyArray<Pick<ExportEntry, "source">>): string =>
  commonSourceRoot(entries.map((entry) => entry.source));

export const entriesFromExports = (pluginRoot: string, exportsField: unknown): ReadonlyArray<ExportEntry> => {
  if (exportsField === undefined) {
    throw commandError(
      "meta:plugin:build requires package.json#exports.",
      'Add package.json#exports, for example { ".": "./src/index.ts" }.',
    );
  }
  if (typeof exportsField === "string") {
    const source = normalizeEntrypoint(pluginRoot, exportsField);
    return [{ key: ".", source, ...distNamesForSource(source, declarationRootDir([{ source }])) }];
  }
  if (typeof exportsField !== "object" || exportsField === null || Array.isArray(exportsField)) {
    throw commandError(
      "package.json#exports must be a string or object map for plugin builds.",
      'Use a simple exports map such as { ".": "./src/index.ts" }.',
    );
  }
  const sources: Array<{ readonly key: string; readonly source: string }> = [];
  for (const [key, value] of Object.entries(exportsField).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!key.startsWith(".")) continue;
    const rawSource = exportSource(value);
    if (rawSource === undefined) {
      throw commandError(
        `package.json#exports[${JSON.stringify(key)}] must declare a string import/default target.`,
        "Use TypeScript source entrypoints that Bun can build.",
      );
    }
    const source = normalizeEntrypoint(pluginRoot, rawSource);
    sources.push({ key, source });
  }
  if (sources.length === 0) {
    throw commandError(
      "package.json#exports does not declare any plugin entrypoints.",
      'Add at least the default export entry, for example { ".": "./src/index.ts" }.',
    );
  }
  const rootDir = declarationRootDir(sources);
  return sources.map((entry) => ({ ...entry, ...distNamesForSource(entry.source, rootDir) }));
};

const packageForDist = (pkg: PackageJson, entries: ReadonlyArray<ExportEntry>, entry: string) => {
  const exports: Record<string, { readonly types: string; readonly import: string }> = {};
  for (const item of entries) exports[item.key] = { types: item.dts, import: item.js };
  return {
    name: pkg.name,
    version: pkg.version,
    type: pkg.type ?? "module",
    exports,
    types: entries.find((item) => item.key === ".")?.dts ?? entries[0]?.dts,
    dependencies: pkg.dependencies,
    peerDependencies: pkg.peerDependencies,
    landoPlugin:
      typeof pkg.landoPlugin === "object" && pkg.landoPlugin !== null && !Array.isArray(pkg.landoPlugin)
        ? { ...pkg.landoPlugin, entry }
        : pkg.landoPlugin,
  };
};

export const writeArtifactPackageJson = async (
  outputDirectory: string,
  pkg: PackageJson,
  entries: ReadonlyArray<ExportEntry>,
): Promise<void> => {
  const defaultEntry = entries.find((item) => item.key === ".") ?? entries[0];
  if (defaultEntry === undefined) return;
  const out = packageForDist(pkg, entries, defaultEntry.js);
  await writeFile(join(outputDirectory, "package.json"), `${JSON.stringify(out, null, 2)}\n`, { flag: "wx" });
};
