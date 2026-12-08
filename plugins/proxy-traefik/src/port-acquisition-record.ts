import { PortNumber, RouterFallbackReason } from "@lando/sdk/schema";
import { Effect, Schema, SchemaTransformation } from "effect";
import { acquisitionStateFile } from "./proxy-paths.ts";
import type { ProxyFileSystem, ProxyPaths } from "./proxy-types.ts";
import { normalizeRouterBindAddress } from "./router-bind-address.ts";

/** Records written before canonical spelling compare equal to the address resolved now. */
const RecordedBindAddress = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: normalizeRouterBindAddress, encode: (address) => address }),
  ),
);

const AcquisitionFingerprintSchema = Schema.Struct({
  http: Schema.Array(PortNumber),
  https: Schema.Array(PortNumber),
  bindAddress: RecordedBindAddress,
});

const FallbackReasons = Schema.Union([
  Schema.Struct({ http: RouterFallbackReason, https: Schema.optionalKey(RouterFallbackReason) }),
  Schema.Struct({ http: Schema.optionalKey(RouterFallbackReason), https: RouterFallbackReason }),
]);
const commonFields = {
  httpPort: PortNumber,
  httpsPort: PortNumber,
  fingerprint: AcquisitionFingerprintSchema,
  appliedFingerprint: Schema.optionalKey(AcquisitionFingerprintSchema),
  engine: Schema.optionalKey(
    Schema.Struct({
      providerId: Schema.String,
      fingerprint: Schema.optionalKey(Schema.String),
    }),
  ),
};
const inactiveFields = {
  ...commonFields,
  helperInstalled: Schema.optionalKey(Schema.Boolean),
  socketsActive: Schema.optionalKey(Schema.Literal(false)),
  bindHttpPort: Schema.optionalKey(Schema.Never),
  bindHttpsPort: Schema.optionalKey(Schema.Never),
};

const noFallbackReasons = {
  fallbackReasons: Schema.optionalKey(Schema.Never),
  refusedBy: Schema.optionalKey(Schema.Never),
};

export const AcquisitionState = Schema.Union([
  Schema.Struct({ ...inactiveFields, ...noFallbackReasons, mode: Schema.Literal("direct") }),
  Schema.Struct({
    ...inactiveFields,
    mode: Schema.Literal("fallback"),
    fallbackReasons: FallbackReasons,
    refusedBy: Schema.optionalKey(
      Schema.Struct({
        http: Schema.optionalKey(Schema.Literal("engine")),
        https: Schema.optionalKey(Schema.Literal("engine")),
      }),
    ),
  }).check(
    Schema.makeFilter(
      ({ httpPort, httpsPort, fallbackReasons, fingerprint, refusedBy, engine }) =>
        (fallbackReasons.http !== undefined) === (httpPort !== fingerprint.http[0]) &&
        (fallbackReasons.https !== undefined) === (httpsPort !== fingerprint.https[0]) &&
        (refusedBy === undefined ||
          (engine !== undefined &&
            (refusedBy.http === undefined ||
              (fallbackReasons.http !== undefined && fallbackReasons.http !== "retained")) &&
            (refusedBy.https === undefined ||
              (fallbackReasons.https !== undefined && fallbackReasons.https !== "retained")))),
      { description: "Reasons must name exactly the schemes that did not select their preferred ports." },
    ),
  ),
  Schema.Struct({ ...inactiveFields, ...noFallbackReasons, mode: Schema.Literal("needs-helper") }),
  Schema.Struct({
    ...commonFields,
    ...noFallbackReasons,
    mode: Schema.Literal("socket-helper"),
    helperInstalled: Schema.Literal(true),
    socketsActive: Schema.Literal(true),
    bindHttpPort: PortNumber,
    bindHttpsPort: PortNumber,
  }),
]);
export type AcquisitionState = typeof AcquisitionState.Type;
const encodeAcquisitionState = Schema.encodeEffect(Schema.fromJsonString(AcquisitionState));

export const writeAcquisitionState = (
  fileSystem: ProxyFileSystem,
  paths: ProxyPaths,
  decision: AcquisitionState,
): Effect.Effect<void, unknown> =>
  encodeAcquisitionState(decision).pipe(
    Effect.flatMap((text) => fileSystem.writeAtomic(acquisitionStateFile(paths), `${text}\n`)),
  );

export const readAcquisitionState = (
  fileSystem: ProxyFileSystem,
  paths: ProxyPaths,
): Effect.Effect<AcquisitionState | undefined> =>
  fileSystem.readText(acquisitionStateFile(paths)).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: () => Schema.decodeUnknownSync(AcquisitionState)(JSON.parse(text)),
        catch: (error) => error,
      }),
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );
