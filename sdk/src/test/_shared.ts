import { DateTime, Effect, Predicate, Schema, Stream } from "effect";

import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  type PlanMetadata,
  PortablePath,
  ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "../schema/index.ts";
import type { ExecChunk } from "../services/index.ts";

export class ContractFailure extends Schema.TaggedError<ContractFailure>()("ContractFailure", {
  message: Schema.String,
  assertion: Schema.String,
  details: Schema.optionalKey(Schema.Unknown),
}) {}

export const TEST_APP_ID = AppId.make("myapp");
export const TEST_SERVICE_NAME = ServiceName.make("web");
export const TEST_PROVIDER_ID = Schema.decodeUnknownSync(ProviderId)("test");
export const TEST_COPY_SOURCE = Schema.decodeUnknownSync(AbsolutePath)("/tmp/lando-copy-in.tar");
export const TEST_SERVICE_PATH = Schema.decodeUnknownSync(PortablePath)("/app");
export const TEST_VOLUME_PATH = Schema.decodeUnknownSync(PortablePath)("/data/payload");

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const utf8 = (value: string): Uint8Array => textEncoder.encode(value);

export const decodeUtf8 = (value: Uint8Array): string => textDecoder.decode(value);

export const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

export const streamBytes = (payload: Uint8Array): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    yield payload;
  },
});

export const collectByteStream = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
): Effect.Effect<Uint8Array, E, R> =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) => concatBytes(Array.from(chunks))),
  );

export const collectStdoutBytes = <E, R>(
  stream: Stream.Stream<ExecChunk, E, R>,
): Effect.Effect<Uint8Array, E | ContractFailure, R> =>
  stream.pipe(
    Stream.runCollect,
    Effect.flatMap((chunks) => {
      const collected = Array.from(chunks);
      const exit = collected.find((chunk): chunk is { readonly exitCode: number } => "exitCode" in chunk);
      if (exit !== undefined && exit.exitCode !== 0) {
        return Effect.fail(contractFailure("runStream exits successfully", { exitCode: exit.exitCode }));
      }

      return Effect.succeed(
        concatBytes(
          collected.flatMap((chunk) => ("kind" in chunk && chunk.kind === "stdout" ? [chunk.chunk] : [])),
        ),
      );
    }),
  );

export const cloneBytes = (payload: Uint8Array): Uint8Array => new Uint8Array(payload);

/**
 * The bytes of one regular `payload` member in an uncompressed ustar archive.
 * Test doubles use it to mirror what a real extractor places on disk without
 * implementing a general tar reader.
 */
export const tarPayloadMember = (archive: Uint8Array): Uint8Array | undefined => {
  const decoder = new TextDecoder();
  let offset = 0;
  const field = (start: number, length: number): string => {
    const bytes = archive.subarray(offset + start, offset + start + length);
    const end = bytes.indexOf(0);
    return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
  };
  while (offset + 512 <= archive.byteLength) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) return undefined;
    const name = field(0, 100);
    const prefix = field(345, 155);
    const sizeText = field(124, 12).trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    const typeflag = block[156] ?? 0;
    const start = offset + 512;
    const end = start + size;
    if (end > archive.byteLength) return undefined;
    const normalized = (prefix.length === 0 ? name : `${prefix}/${name}`).replace(/^\.\//u, "");
    if (normalized === "payload" && (typeflag === 0 || typeflag === 0x30)) {
      return archive.slice(start, end);
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return undefined;
};

export const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) return false;
  return left.every((byte, index) => byte === right[index]);
};

export const sampleBytes = (...bytes: ReadonlyArray<number>): Uint8Array => new Uint8Array(bytes);

export const testCapabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  ephemeralServiceRun: true,
  serviceInit: true,
  parkedServices: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: true,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "native",
  volumeArchive: true,
  serviceFileCopy: "exec",
  artifactExport: true,
  artifactImport: true,
  ephemeralMounts: true,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported",
  bindOwnership: "unknown",
  privilegedServices: false,
  architectureEmulation: true,
  composeSpec: "native",
  composeKnobs: { supported: ["restart", "cap_add", "shm_size", "extra_hosts"] },
  composeServiceFields: { supported: ["labels", "configs"] },
  authoredNetworks: true,
  appNetworkAttach: false,
  composeProjectFields: { supported: ["configs"] },
  providerExtensions: [],
};

export const planMetadata: PlanMetadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-10T18:51:00Z"),
  source: "@lando/sdk/test",
  runtime: 4,
};

/** The contract service writes this line in two delayed pieces. */
export const CONTRACT_SPLIT_LINE = "lando-contract-split-line";
/** Longer than Docker's 16 KiB partial-message split, shorter than the 64 KiB line bound. */
export const CONTRACT_LONG_LINE = "L".repeat(20_000);
// Node as PID 1 ignores SIGTERM, so without the handler every stop waits out the engine's grace period.
const CONTRACT_SERVICE_SCRIPT =
  "process.on('SIGTERM', () => process.exit(0)); process.stdout.write('lando-contract-split-'); setTimeout(() => { process.stdout.write('line\\n'); process.stdout.write('L'.repeat(20000) + '\\n'); console.log('lando-contract-ready'); setInterval(() => console.log('lando-contract-ready'), 1000); }, 300)";

/** Whether a planned service runs the contract program, whose console output fakes simulate. */
export const runsContractServiceScript = (service: ServicePlan | undefined): boolean =>
  typeof service?.command !== "string" && service?.command?.[2] === CONTRACT_SERVICE_SCRIPT;

export const makeTestServicePlan = (providerId: ProviderId): ServicePlan => ({
  name: TEST_SERVICE_NAME,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", CONTRACT_SERVICE_SCRIPT],
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata: planMetadata,
  extensions: {},
});

export const makeTestAppPlan = (providerId: ProviderId): CurrentExecutableAppPlan => {
  const testServicePlan = makeTestServicePlan(providerId);

  return {
    valueModel: 1,
    id: TEST_APP_ID,
    name: "My App",
    slug: "myapp",
    root: AbsolutePath.make("/tmp/lando-sdk-contract-myapp"),
    provider: providerId,
    services: { [TEST_SERVICE_NAME]: testServicePlan },
    primaryService: TEST_SERVICE_NAME,
    routes: [],
    stores: [],
    fileSync: [],
    metadata: planMetadata,
    extensions: {},
  };
};

export const contractFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `RuntimeProvider contract failed: ${assertion}`,
    assertion,
    details,
  });

export const requireContract = (condition: boolean, assertion: string, details?: unknown) =>
  condition ? Effect.void : Effect.fail(contractFailure(assertion, details));

export const mapProviderFailure =
  (assertion: string) =>
  (details: unknown): ContractFailure =>
    contractFailure(assertion, details);

export const mapProviderOrContractFailure =
  (assertion: string) =>
  (details: unknown): ContractFailure =>
    details instanceof ContractFailure ? details : contractFailure(assertion, details);

export const isStream = (value: unknown): boolean => Stream.TypeId in Object(value);

/**
 * Recognizes an SDK tagged error by its `_tag` (every SDK error's identifier is its tag). Plugin
 * authors run these kits in their own process, where a second `@lando/sdk` copy is legitimate,
 * so the kit accepts the contract's failure from any copy instead of checking class identity.
 */
export const isSdkError = <E extends { readonly _tag: string }>(
  value: unknown,
  errorClass: { readonly identifier: string; new (...args: never): E },
): value is E => Predicate.isTagged(value, errorClass.identifier);

export const CAPABILITY_KEYS = Object.keys(ProviderCapabilities.fields) as ReadonlyArray<
  keyof typeof ProviderCapabilities.fields
>;
export const OPTIONAL_CAPABILITY_KEYS = new Set<keyof typeof ProviderCapabilities.fields>([
  "agentSocket",
  "appNetworkAttach",
  "composeProjectFields",
  "composePreservedPaths",
  "composeServiceFields",
  "fileSyncTargets",
  "hostProxy",
  "serializesVolumeCopyUp",
  "volumeArchive",
]);
export const REQUIRED_CAPABILITY_KEYS = CAPABILITY_KEYS.filter((key) => !OPTIONAL_CAPABILITY_KEYS.has(key));

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** Context property names that reveal provider identity or capabilities to a feature. */
export const providerCapabilityReads = new Set(["capabilities", "provider", "providerId"]);
