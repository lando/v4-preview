#!/usr/bin/env bun
import { resolve } from "node:path";
import { Effect } from "effect";
import {
  NODE_SOURCE_COMMITS,
  NODE_VERSIONS,
  RUNNER_SOURCE_COMMIT,
  RUNNER_VERSION,
  decodePinCatalog,
  pinError,
} from "../plugins/github-actions/src/pins-schema.ts";
import { writeFormattedOutput } from "./_codegen-output.ts";
import { GITHUB_ACTIONS_PIN_INPUTS as reviewed } from "./github-actions-pin-inputs.ts";

const architectures = ["x64", "arm64"] as const;
const runtimes = ["node20", "node24"] as const;
type Archive = {
  readonly file: string;
  readonly url: string;
  readonly sizeBytes: number;
  readonly sha256: string;
};
type Member = {
  readonly member: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly elfMachine: number;
};
type Inputs = Pick<typeof reviewed, "images" | "sourceFiles" | "notices"> & {
  readonly nodeArchives: readonly Archive[];
  readonly runnerArchives: readonly Archive[];
  readonly members: ReadonlyArray<{ readonly archive: string; readonly members: readonly Member[] }>;
};

const runnerFile = (arch: string) => `actions-runner-linux-${arch}-${RUNNER_VERSION}.tar.gz`;
const nodeRoot = (version: string, arch: string) => `node-v${version}-linux-${arch}`;
const external = (runtime: string) => `./externals/${runtime}/bin/node`;
const targets = architectures.flatMap((arch) => [
  { arch, runtime: undefined, file: runnerFile(arch) },
  ...runtimes.map((runtime) => ({ arch, runtime, file: `${nodeRoot(NODE_VERSIONS[runtime], arch)}.tar.gz` })),
]);

/** Pure offline projection of reviewed upstream receipts. Never download during codegen. */
export const buildGithubActionsPins = (inputs: Inputs = reviewed) => {
  if (
    inputs.members.length !== targets.length ||
    inputs.nodeArchives.length + inputs.runnerArchives.length !== targets.length
  )
    return Effect.fail(pinError("invalid-catalog"));
  const artifacts = [];
  const memberIndex = new Map<string, readonly Member[]>();
  for (const { arch, runtime, file } of targets) {
    const runner = runtime === undefined;
    const version = runner ? RUNNER_VERSION : NODE_VERSIONS[runtime];
    const receipt = (runner ? inputs.runnerArchives : inputs.nodeArchives).find(
      (entry) => entry.file === file,
    );
    const members = inputs.members.find((entry) => entry.archive === file)?.members;
    // Listener and Alpine receipts document the upstream runner layout only.
    const allowed = runner
      ? [
          "./bin/Runner.Listener",
          ...runtimes.map(external),
          ...(arch === "x64" ? runtimes.map((id) => external(`${id}_alpine`)) : []),
        ]
      : [`${nodeRoot(version, arch)}/bin/node`];
    if (
      !receipt ||
      !members ||
      new Set(members.map(({ member }) => member)).size !== members.length ||
      members.some(({ member }) => !allowed.includes(member))
    )
      return Effect.fail(pinError("invalid-catalog"));
    memberIndex.set(file, members);
    artifacts.push({
      id: file,
      filename: file,
      kind: runner ? "runner-archive" : "node-archive",
      os: "linux",
      arch,
      libc: "glibc",
      version,
      url: receipt.url,
      checksumSourceUrl: runner
        ? `https://github.com/actions/runner/releases/tag/v${RUNNER_VERSION}`
        : `https://nodejs.org/dist/v${version}/SHASUMS256.txt`,
      sha256: receipt.sha256,
      sizeBytes: receipt.sizeBytes,
      archive: "tar.gz",
      noticeIds: runner ? ["runner", ...runtimes] : [runtime],
    });
  }
  artifacts.sort((a, b) => a.id.localeCompare(b.id));
  const nodeRuntimes = runtimes
    .flatMap((runtime) =>
      architectures.flatMap((arch) =>
        (["nodejs", "runner-externals"] as const).map((source) => {
          const version = NODE_VERSIONS[runtime];
          const artifactId = source === "nodejs" ? `${nodeRoot(version, arch)}.tar.gz` : runnerFile(arch);
          const member = source === "nodejs" ? `${nodeRoot(version, arch)}/bin/node` : external(runtime);
          const binary = memberIndex.get(artifactId)?.find((entry) => entry.member === member);
          return {
            id: `${runtime}-linux-${arch}-${source}`,
            runtime,
            os: "linux",
            arch,
            libc: "glibc",
            source,
            nodeVersion: version,
            sourceCommit: NODE_SOURCE_COMMITS[runtime],
            artifactId,
            member,
            binary: binary && {
              sha256: binary.sha256,
              sizeBytes: binary.sizeBytes,
              elfMachine: binary.elfMachine,
              elfClass: 64,
              endianness: "little",
            },
            ...(source === "runner-externals" ? { runnerRelativePath: `externals/${runtime}/bin/node` } : {}),
            containerCompatibility: "unverified",
          };
        }),
      ),
    )
    .sort((a, b) => a.id.localeCompare(b.id));
  const images = inputs.images
    .map((image) => ({
      ...image,
      id: `actions-runner-${RUNNER_VERSION}-linux-${image.arch}`,
      os: "linux",
      libc: "glibc",
      repository: "ghcr.io/actions/actions-runner",
      image: `ghcr.io/actions/actions-runner@${image.manifestDigest}`,
      discoveryTag: RUNNER_VERSION,
      releaseUrl: `https://github.com/actions/runner/releases/tag/v${RUNNER_VERSION}`,
      runnerSourceConformanceCommit: RUNNER_SOURCE_COMMIT,
      buildProvenance: "unverified",
      providerAcceptance: "unverified",
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return decodePinCatalog({
    schemaVersion: 1,
    runner: {
      version: RUNNER_VERSION,
      sourceCommit: RUNNER_SOURCE_COMMIT,
      sourceUrl: `https://github.com/actions/runner/tree/${RUNNER_SOURCE_COMMIT}`,
      sourceFiles: inputs.sourceFiles.map((file) => ({
        ...file,
        sourceUrl: `https://raw.githubusercontent.com/actions/runner/${RUNNER_SOURCE_COMMIT}/${file.path}`,
      })),
    },
    artifacts,
    nodeRuntimes,
    images,
    notices: inputs.notices,
  });
};

export const generateGithubActionsPins = async (): Promise<void> => {
  const catalog = await Effect.runPromise(buildGithubActionsPins());
  await writeFormattedOutput(
    resolve(import.meta.dirname, "../plugins/github-actions/src/pins.json"),
    `${JSON.stringify(catalog, null, 2)}\n`,
  );
};
if (import.meta.main) await generateGithubActionsPins();
