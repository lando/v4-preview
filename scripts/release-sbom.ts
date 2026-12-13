import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { basename, dirname, join } from "node:path/posix";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { CI_PLATFORMS, releaseBinaryFileName } from "./ci-platforms.ts";
import { compiledBinaryInventory } from "./compiled-binary-inventory.ts";
import { readPackageMetadata } from "./compiled-binary-licenses.ts";
import { releasePackageWorkspaces } from "./prepare-npm-dev-packages.ts";

export type ReleaseSbomArtifactKind = "binary" | "library" | "installer" | "trust-root";

export interface ReleaseSbomArtifactInput {
  readonly kind: ReleaseSbomArtifactKind;
  readonly path: string;
}

export interface GenerateReleaseSbomsInput {
  readonly version: string;
  readonly manifestPath: string;
  readonly artifacts: ReadonlyArray<ReleaseSbomArtifactInput>;
}

interface ReleaseManifestSbomEntry {
  readonly path: string;
  readonly sha256: string;
}

interface ReleaseManifestArtifactEntry {
  readonly kind: ReleaseSbomArtifactKind;
  readonly path: string;
  readonly sha256: string;
  readonly sbom?: ReleaseManifestSbomEntry;
}

interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly artifacts: Record<string, ReleaseManifestArtifactEntry>;
}

const repoRoot = resolve(import.meta.dirname, "..");
const containerHelperLandofile = new URL("../core/container-helper/.lando.yml", import.meta.url);

/** Go toolchain that builds the embedded in-container helper, from its pinned builder image. */
const containerHelperGoVersion = async (): Promise<string> => {
  const match = /golang:(\d+\.\d+\.\d+)/u.exec(await readFile(containerHelperLandofile, "utf8"));
  if (match?.[1] === undefined)
    throw new Error("core/container-helper/.lando.yml does not pin a golang image version.");
  return match[1];
};
const artifactFormatError = "--artifact must be formatted as <binary|library>:<path>";

const normalizeManifestPath = (path: string): string => path.replace(/^\.\//, "");

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const sbomPathForArtifact = (artifactPath: string, version: string): string => {
  const normalized = normalizeManifestPath(artifactPath);
  const dir = dirname(normalized);
  const base = basename(normalized);
  const extension = base.endsWith(".exe") ? ".exe" : base.endsWith(".tgz") ? ".tgz" : "";
  const stem = extension === "" ? base : base.slice(0, -extension.length);
  const versionedStem = stem.endsWith(`-${version}`) ? stem : `${stem}-${version}`;
  const sbomBase = `${versionedStem}-sbom.cdx.json`;
  return dir === "." ? sbomBase : join(dir, sbomBase);
};

const assertObjectRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
};

const readManifest = async (manifestPath: string): Promise<ReleaseManifest> => {
  try {
    const root = assertObjectRecord(JSON.parse(await readFile(manifestPath, "utf8")), "release manifest");
    const artifactsValue = root.artifacts;
    const artifactRecords =
      artifactsValue === undefined ? {} : assertObjectRecord(artifactsValue, "artifacts");
    const artifacts: Record<string, ReleaseManifestArtifactEntry> = {};

    for (const [name, value] of Object.entries(artifactRecords)) {
      const entry = assertObjectRecord(value, `artifact ${name}`);
      const kind = entry.kind;
      const path = entry.path;
      const sha256 = entry.sha256;
      if (
        (kind !== "binary" && kind !== "library" && kind !== "installer" && kind !== "trust-root") ||
        typeof path !== "string" ||
        typeof sha256 !== "string"
      ) {
        throw new Error(`artifact ${name} is not a release manifest artifact entry`);
      }
      const sbomValue = entry.sbom;
      const sbom =
        sbomValue === undefined ? undefined : assertObjectRecord(sbomValue, `artifact ${name} sbom`);
      artifacts[name] = {
        kind,
        path,
        sha256,
        ...(sbom === undefined
          ? {}
          : {
              sbom: {
                path: typeof sbom.path === "string" ? sbom.path : "",
                sha256: typeof sbom.sha256 === "string" ? sbom.sha256 : "",
              },
            }),
      };
    }

    return { schemaVersion: 1, artifacts };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { schemaVersion: 1, artifacts: {} };
    }
    throw error;
  }
};

const assertGeneratedManifestSboms = async (manifest: ReleaseManifest): Promise<void> => {
  for (const [name, entry] of Object.entries(manifest.artifacts)) {
    const sbom = entry.sbom;
    if (sbom === undefined || sbom.path === "" || sbom.sha256 === "") {
      throw new Error(`Release manifest artifact ${name} lacks a matching SBOM.`);
    }
    const actualSbomSha = sha256(await readFile(sbom.path));
    if (actualSbomSha !== sbom.sha256) {
      throw new Error(`Release manifest artifact ${name} has an SBOM checksum mismatch.`);
    }
  }
};

const readPackageComponents = async (
  kind: ReleaseSbomArtifactKind,
  artifactName: string,
  version: string,
  bytes: Buffer,
): Promise<ReadonlyArray<Record<string, unknown>>> => {
  if (kind === "installer" || kind === "trust-root") return [];
  if (kind === "library")
    return ["@lando/core", "@lando/sdk"].map((name) => ({ type: "library", name, version }));

  const platform = CI_PLATFORMS.find((candidate) => releaseBinaryFileName(candidate) === artifactName);
  if (platform === undefined) throw new Error(`Unknown release binary target: ${artifactName}`);
  const { roots, archive, inputs } = await compiledBinaryInventory(platform.id, version);
  // Bun inserts its own hash before .gz. The packer's digest binds the archive name to
  // the target, SDK and locked toolchain, even after the executable is moved or signed.
  if (!bytes.includes(basename(archive, ".gz")))
    throw new Error(
      `${artifactName} does not contain the expected ${platform.id} authoring kit. Rebuild from these release inputs.`,
    );
  const packages = await Promise.all([...roots].map(readPackageMetadata));
  // Runtime and authoring dependencies overlap. Keep distinct installed versions of each package.
  const npm = new Map(packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]));
  const components: Record<string, unknown>[] = [];
  for (const [, pkg] of [...npm].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    components.push({
      type: "library",
      name: pkg.name,
      version: pkg.version,
      ...(pkg.license === undefined ? {} : { licenses: [{ expression: pkg.license }] }),
    });
  }

  // Workspace versions are stamped at release. Only report packages contributing to this bundle.
  for (const path of releasePackageWorkspaces) {
    const directory = resolve(repoRoot, path);
    if (!inputs.some((input) => input.startsWith(directory + sep))) continue;
    const { name } = await readPackageMetadata(directory);
    components.push({ type: "library", name, version });
  }
  if (inputs.includes(resolve(repoRoot, "scaffold/src/generated/bundled-recipes.ts"))) {
    for (const {
      manifest: { snapshot },
    } of BUNDLED_RECIPES) {
      const { packageName, manifestVersion, contentDigest } = snapshot.identity;
      components.push({
        type: "data",
        name: packageName,
        version: manifestVersion,
        hashes: [{ alg: "SHA-256", content: contentDigest.slice("sha256:".length) }],
        components: snapshot.assets.map(({ dest, digest }) => ({
          type: "file",
          name: dest,
          hashes: [{ alg: "SHA-256", content: digest.slice("sha256:".length) }],
        })),
      });
    }
  }
  return [
    ...components,
    { type: "platform", name: "bun", version: Bun.version },
    {
      type: "library",
      name: "go-stdlib",
      version: await containerHelperGoVersion(),
      description: "Go standard library and runtime statically linked into the in-container helper",
      licenses: [{ license: { id: "BSD-3-Clause" } }],
    },
  ];
};

const buildCycloneDxSbom = async (
  artifact: ReleaseSbomArtifactInput,
  version: string,
  artifactSha256: string,
  bytes: Buffer,
): Promise<Record<string, unknown>> => {
  const artifactName = basename(normalizeManifestPath(artifact.path));
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      tools: {
        components: [
          {
            type: "application",
            name: "@lando/core release-sbom",
            version,
          },
        ],
      },
      component: {
        type: "file",
        name: artifactName,
        version,
        hashes: [{ alg: "SHA-256", content: artifactSha256 }],
        properties: [{ name: "lando:artifact-kind", value: artifact.kind }],
      },
    },
    components: await readPackageComponents(artifact.kind, artifactName, version, bytes),
  };
};

export const generateReleaseSboms = async ({
  version,
  manifestPath,
  artifacts,
}: GenerateReleaseSbomsInput): Promise<ReleaseManifest> => {
  const manifest = await readManifest(manifestPath);

  const nextArtifacts: Record<string, ReleaseManifestArtifactEntry> = { ...manifest.artifacts };
  for (const artifact of artifacts) {
    const normalizedPath = normalizeManifestPath(artifact.path);
    const artifactName = basename(normalizedPath);
    const bytes = await readFile(artifact.path);
    const artifactSha256 = sha256(bytes);
    const sbomPath = sbomPathForArtifact(artifact.path, version);
    const sbom = await buildCycloneDxSbom(artifact, version, artifactSha256, bytes);
    const sbomJson = `${JSON.stringify(sbom, null, 2)}\n`;
    await mkdir(dirname(sbomPath), { recursive: true });
    await writeFile(sbomPath, sbomJson, "utf8");
    nextArtifacts[artifactName] = {
      kind: artifact.kind,
      path: normalizedPath,
      sha256: artifactSha256,
      sbom: { path: normalizeManifestPath(sbomPath), sha256: sha256(sbomJson) },
    };
  }

  const nextManifest: ReleaseManifest = { schemaVersion: 1, artifacts: nextArtifacts };
  await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
  await assertGeneratedManifestSboms(nextManifest);
  return nextManifest;
};

const parseCliArgs = (args: ReadonlyArray<string>): GenerateReleaseSbomsInput => {
  let version: string | undefined;
  let manifestPath = "dist/release-artifacts.json";
  const artifacts: Array<ReleaseSbomArtifactInput> = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      throw new Error("Unexpected empty release-sbom argument.");
    }
    const readValue = (label: string): string => {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${label} expects a value`);
      index += 1;
      return value;
    };

    if (arg === "--version") {
      version = readValue("--version");
      continue;
    }
    if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
      continue;
    }
    if (arg === "--manifest") {
      manifestPath = readValue("--manifest");
      continue;
    }
    if (arg.startsWith("--manifest=")) {
      manifestPath = arg.slice("--manifest=".length);
      continue;
    }
    if (arg === "--artifact") {
      artifacts.push(parseArtifact(readValue("--artifact")));
      continue;
    }
    if (arg.startsWith("--artifact=")) {
      artifacts.push(parseArtifact(arg.slice("--artifact=".length)));
      continue;
    }
    throw new Error(`Unknown release-sbom argument: ${arg}`);
  }

  if (version === undefined || version === "") throw new Error("--version is required");
  if (artifacts.length === 0) throw new Error("At least one --artifact is required");
  return { version, manifestPath, artifacts };
};

const parseArtifact = (value: string): ReleaseSbomArtifactInput => {
  const separator = value.indexOf(":");
  if (separator === -1) throw new Error(artifactFormatError);
  const kind = value.slice(0, separator);
  const path = value.slice(separator + 1);
  if (
    (kind !== "binary" && kind !== "library" && kind !== "installer" && kind !== "trust-root") ||
    path === ""
  ) {
    throw new Error(artifactFormatError);
  }
  return { kind, path };
};

if (import.meta.main) {
  await generateReleaseSboms(parseCliArgs(process.argv.slice(2)));
}
