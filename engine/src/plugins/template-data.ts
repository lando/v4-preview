import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configRecord } from "@lando/paths/config-sources";
import { mapFailures } from "@lando/sdk/command-result";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { PluginManifestError, isErrnoCode } from "@lando/sdk/errors";
import { decodeTemplateDataPackage, isTemplateDataPackageIdentity } from "@lando/sdk/schema";
import { PathsService, PluginTrustStore } from "@lando/sdk/services";
import { PLAIN_YAML_POLICY, readYamlDocument, yamlChild } from "@lando/sdk/yaml";
import { Effect } from "effect";
import { visit } from "jsonc-parser";
import { readHostFile } from "../project-approval/host-files.ts";
import { inspectRegistryEntries } from "./installed-registry.ts";
import { installedPluginRegistryPath } from "./installed-registry-file.ts";
import { PluginManifestResolution, type ResolvedPluginManifests } from "./manifest-resolution.ts";
import { pinPluginPackageRoot } from "./plugin-module-path.ts";

const refused = () =>
  new PluginManifestError({
    message: "Cannot verify the installed plugin's template or recipe declarations.",
    issues: [],
    remediation: "Check the selected plugin, its installation, trust and data directories.",
  });

const fileLimit = 1024 * 1024;

// Reject repeated JSON keys (including escaped spellings) before JSON.parse can pick a winner.
const uniqueObject = (text: string) => {
  const keys: Set<string>[] = [];
  const depth = (path: readonly unknown[]) => {
    if (path.length > 64) throw refused();
  };
  visit(
    text,
    {
      onError: () => {
        throw refused();
      },
      onObjectBegin: (_o, _l, _r, _c, path) => {
        depth(path());
        keys.push(new Set());
      },
      onArrayBegin: (_o, _l, _r, _c, path) => depth(path()),
      onObjectEnd: () => {
        keys.pop();
      },
      onObjectProperty: (key) => {
        const current = keys.at(-1);
        if (!current || key === "__proto__" || current.has(key)) throw refused();
        current.add(key);
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  );
  const value: unknown = JSON.parse(text);
  if (!configRecord(value)) throw refused();
  return value;
};

const readPinned = async (file: string) => {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(fileLimit)) throw refused();
  const read = await readHostFile(file, { limit: fileLimit, admits: (location) => location === file });
  if (read.kind !== "content" || read.content.length > fileLimit) throw refused();
  const verify = async () => {
    const after = await lstat(file, { bigint: true });
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.ctimeNs !== before.ctimeNs ||
      (await realpath(file)) !== file
    )
      throw refused();
  };
  return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.content), verify };
};

const requireAbsent = async (file: string) => {
  try {
    await lstat(file);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  throw refused();
};

interface DataRequest {
  readonly name: string;
  readonly version: string;
}

// Recheck only registry metadata under the roots authorized by selection. Calling the
// executable resolver's refresh here would follow arbitrary registry package paths.
const verifyRegistries = async (selection: ResolvedPluginManifests, pluginsRoot: string, name: string) => {
  const checks: Array<() => Promise<void>> = [];
  let userSeen = false;
  for (const { path, source, entries } of selection.registries) {
    if (source === "user") {
      if (path !== pluginsRoot || userSeen) throw refused();
      userSeen = true;
    } else if (Object.hasOwn(entries, name)) throw refused();
    const file = installedPluginRegistryPath(path);
    let current: Awaited<ReturnType<typeof readPinned>>;
    try {
      current = await readPinned(file);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT") || Object.keys(entries).length !== 0) throw error;
      checks.push(() => requireAbsent(file));
      continue;
    }
    const { registry, failures } = inspectRegistryEntries(path, uniqueObject(current.text));
    if (failures.length || canonicalJson(registry) !== canonicalJson(entries)) throw refused();
    checks.push(current.verify);
  }
  if (!userSeen) throw refused();
  return checks;
};

const verifyInstallation = async (
  pluginsRoot: string,
  { name, version }: DataRequest,
  selection: ResolvedPluginManifests,
) => {
  const root = await pinPluginPackageRoot(pluginsRoot);
  if (root.canonical !== pluginsRoot) throw refused();
  const checks = await verifyRegistries(selection, pluginsRoot, name);
  const registry = selection.registries.find((source) => source.source === "user")?.entries;
  if (!registry) throw refused();
  const record = registry[name];
  const path = resolve(pluginsRoot, name, version);
  if (
    !Object.hasOwn(registry, name) ||
    !record ||
    record.name !== name ||
    record.version !== version ||
    record.source !== "installed" ||
    !record.requestedSelector ||
    record.linkedPath !== undefined ||
    record.git !== undefined ||
    record.path !== path ||
    Object.entries(registry).some(
      ([key, entry]) => key !== name && (entry.name === name || entry.path === path),
    )
  )
    throw refused();
  const pinned = await pinPluginPackageRoot(path);
  if (pinned.canonical !== path) throw refused();
  const pkg = await readPinned(join(path, "package.json"));
  return { path, checks, pkg, packageJson: uniqueObject(pkg.text) };
};

// Inspect identity and the declared YAML manifests only. No path or executable manifest
// leaves the reader. Digests describe the observed bytes, never consent to apply them.
export const inspectInstalledTemplateData = Effect.fn("Plugin.inspectInstalledTemplateData")(function* (
  request: DataRequest,
) {
  const { name, version } = request;
  if (!isTemplateDataPackageIdentity({ name, version })) return yield* refused();
  // The executable catalog must retain its original decision. Only inspect a single
  // rejected user registration, never a disabled name or a competing selected owner.
  const selection = yield* PluginManifestResolution;
  const rejected = selection.diagnostics.filter((d) => d.loser?.pluginName === name);
  if (
    selection.diagnosticsTruncated ||
    selection.matchedDisables.has(name) ||
    selection.plugins.some((plugin) => plugin.manifest.name === name) ||
    rejected.length !== 1 ||
    rejected[0]?._tag !== "PluginManifestError" ||
    rejected[0]?.loser?.source !== "user"
  )
    return yield* refused();
  const trust = yield* PluginTrustStore;
  if (!(yield* trust.isPluginTrusted(name).pipe(mapFailures(refused)))) return yield* refused();
  const { pluginsDir } = yield* PathsService;
  const installation = yield* Effect.tryPromise({
    try: () => verifyInstallation(pluginsDir, { name, version }, selection),
    catch: refused,
  });
  const { path, pkg, checks, packageJson } = installation;
  const data = yield* decodeTemplateDataPackage(packageJson).pipe(mapFailures(refused));
  if (
    !data.dataOnly ||
    !data.enabled ||
    data.bundled ||
    data.name !== name ||
    data.version !== version ||
    !data.contributions.length ||
    data.contributions.length > 128
  )
    return yield* refused();
  return yield* Effect.tryPromise({
    try: async () => {
      checks.push(pkg.verify);
      const result = [];
      let remaining = 8 * fileLimit;
      for (const { path: directory, ...entry } of data.contributions) {
        const dir = join(path, directory);
        if ((await realpath(dir)) !== dir) throw refused();
        const manifest = await readPinned(join(dir, `${entry.kind}.yml`));
        remaining -= Buffer.byteLength(manifest.text);
        if (remaining < 0) throw refused();
        const yaml = readYamlDocument(manifest.text, PLAIN_YAML_POLICY);
        const id = yamlChild(yaml.root, "id")?.value;
        if (id?.kind !== "scalar" || id.value !== entry.id || yaml.root.entries.some((e) => e.merge))
          throw refused();
        checks.push(
          manifest.verify,
          () => requireAbsent(join(dir, "recipe.ts")),
          () => requireAbsent(join(dir, entry.kind === "template" ? "recipe.yml" : "template.yml")),
        );
        result.push({ ...entry, manifestDigest: sha256Hex(manifest.text) });
      }
      for (const check of checks.reverse()) await check();
      return result;
    },
    catch: refused,
  });
});
