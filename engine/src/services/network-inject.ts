import { join, resolve } from "node:path";
import { type LoadedCaPem, loadCaPems, resolveServiceInherit } from "@lando/http-client/network-trust";
import { assertUnderRoot } from "@lando/landofile/include-guard";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { NetworkTrustPlan } from "@lando/sdk/network-trust";
import type { ServiceConfig, ServiceInheritDefaults, TrustedCaCert } from "@lando/sdk/schema";
import { validationIssue } from "@lando/sdk/schema";
import type { FileSystem, LandoPaths, ServiceTypeResolution } from "@lando/sdk/services";
import { type Context, Effect } from "effect";

import type { RouteTrust } from "../planner/local-ca-trust.ts";

const CERTIFICATE_PEM_PATTERN = /^(?:\s*-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\s*)+$/u;
export const SECURITY_FEATURE_ID = "lando.security" as const;
/** The image build step in which `lando.security` installs the injected CAs. */
const TRUST_STORE_STEP_ID = "lando.security:trust-store" as const;

/** Puts the injected CAs first, so every later step can download through a proxy that re-signs TLS. */
export const trustStoreFirst = <Step extends { readonly id?: string | undefined }>(
  steps: readonly Step[],
): Step[] => [
  ...steps.filter((step) => step.id === TRUST_STORE_STEP_ID),
  ...steps.filter((step) => step.id !== TRUST_STORE_STEP_ID),
];

interface SecurityFeatureConfig extends Readonly<Record<string, unknown>> {
  readonly injectCa: boolean;
  readonly injectProxy: boolean;
  readonly localCaTrust: boolean;
  readonly cas: ReadonlyArray<{ readonly path: string; readonly digest: string }>;
  readonly proxy?: NetworkTrustPlan["proxy"];
}

interface ResolveSecurityFeatureInput {
  readonly appName: string;
  readonly appRoot: string;
  readonly serviceName: string;
  readonly service: Pick<ServiceConfig, "tls" | "outboundProxy">;
  readonly base: ServiceTypeResolution["base"];
  /** The app-wide levels below a `lando` service's own keys, highest first. */
  readonly serviceDefaults: readonly (ServiceInheritDefaults | undefined)[];
  readonly networkPlan: NetworkTrustPlan;
  readonly globalCas: ReadonlyArray<LoadedCaPem>;
  readonly fileSystem?: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly paths?: LandoPaths | undefined;
  readonly routeTrust: RouteTrust;
}

const validationError = (input: ResolveSecurityFeatureInput, message: string): LandofileValidationError =>
  new LandofileValidationError({
    message: `Service ${input.serviceName} tls.ca.certs ${message}`,
    remediation: "Use readable PEM certificate files for tls.ca.certs, or disable CA injection.",
    file: input.appRoot,
    issues: [
      validationIssue(
        ["services", input.serviceName, "tls", "ca", "certs"],
        `Service ${input.serviceName} tls.ca.certs ${message}`,
      ),
    ],
  });

const validatePem = (
  input: ResolveSecurityFeatureInput,
  ca: LoadedCaPem,
): Effect.Effect<LoadedCaPem, LandofileValidationError> =>
  CERTIFICATE_PEM_PATTERN.test(ca.pem)
    ? Effect.succeed(ca)
    : Effect.fail(
        validationError(
          input,
          `must resolve to a valid PEM certificate; ${ca.path} did not contain a complete CERTIFICATE block.`,
        ),
      );

const loadPaths = (
  input: ResolveSecurityFeatureInput,
  paths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<LoadedCaPem>, LandofileValidationError> =>
  loadCaPems(paths).pipe(
    mapFailures((cause) => validationError(input, `${cause.message}. ${cause.remediation}`)),
    Effect.flatMap((loaded) => Effect.forEach(loaded, (ca) => validatePem(input, ca))),
  );

export const loadGlobalSecurityCas = (
  appRoot: string,
  paths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<LoadedCaPem>, LandofileValidationError> =>
  loadCaPems(paths).pipe(
    mapFailures(
      (cause) =>
        new LandofileValidationError({
          message: `Global network CA could not be loaded: ${cause.message}. ${cause.remediation}`,
          remediation: cause.remediation,
          file: appRoot,
          issues: [
            validationIssue(
              ["tls", "ca", "certs"],
              `Global network CA could not be loaded: ${cause.message}. ${cause.remediation}`,
            ),
          ],
        }),
    ),
    Effect.flatMap((cas) =>
      Effect.forEach(cas, (ca) =>
        CERTIFICATE_PEM_PATTERN.test(ca.pem)
          ? Effect.succeed(ca)
          : Effect.fail(
              new LandofileValidationError({
                message: `Global network CA ${ca.path} must contain a valid PEM certificate. Point tls.ca.certs or LANDO_TLS_CA_CERTS at a complete CERTIFICATE block.`,
                remediation: "Point tls.ca.certs or LANDO_TLS_CA_CERTS at a complete CERTIFICATE block.",
                file: appRoot,
                issues: [
                  validationIssue(
                    ["tls", "ca", "certs"],
                    `Global network CA ${ca.path} must contain a valid PEM certificate. Point tls.ca.certs or LANDO_TLS_CA_CERTS at a complete CERTIFICATE block.`,
                  ),
                ],
              }),
            ),
      ),
    ),
  );

const isInlinePemInput = (value: string): boolean =>
  value.includes("-----BEGIN CERTIFICATE-----") || value.includes("\n") || value.includes("\r");

const loadProjectCas = (
  input: ResolveSecurityFeatureInput,
  cacheDirectory: string,
  paths: ReadonlyArray<TrustedCaCert>,
): Effect.Effect<ReadonlyArray<LoadedCaPem>, LandofileValidationError> =>
  Effect.forEach(paths, (entry) => {
    if (typeof entry !== "string") {
      const digest = sha256Hex(entry.value);
      if (digest !== entry.checksum) {
        return Effect.fail(
          validationError(input, `import checksum for ${entry.path} did not match its PEM content.`),
        );
      }
      return validatePem(input, {
        path: join(cacheDirectory, `import-${digest}-${entry.basename.replace(/[^A-Za-z0-9._-]/gu, "-")}`),
        pem: entry.value,
        digest,
      });
    }
    const authoredPath = entry;
    if (isInlinePemInput(authoredPath)) {
      const digest = sha256Hex(authoredPath);
      return validatePem(input, {
        path: join(cacheDirectory, `inline-${digest}.pem`),
        pem: authoredPath,
        digest,
      });
    }

    const candidate = resolve(input.appRoot, authoredPath);
    return Effect.tryPromise({
      try: () => assertUnderRoot(input.appRoot, candidate, authoredPath),
      catch: () =>
        validationError(
          input,
          `path ${authoredPath} must stay inside the app root. Move the certificate into the app or remove the entry.`,
        ),
    }).pipe(
      Effect.flatMap((containedPath) => loadPaths(input, [containedPath])),
      Effect.flatMap(([ca]) =>
        ca === undefined
          ? Effect.fail(validationError(input, `path ${authoredPath} did not produce a CA certificate.`))
          : Effect.succeed(ca),
      ),
    );
  });

const dedupeCas = (cas: ReadonlyArray<LoadedCaPem>): ReadonlyArray<LoadedCaPem> => {
  const seen = new Set<string>();
  return cas.filter((ca) => {
    if (seen.has(ca.digest)) return false;
    seen.add(ca.digest);
    return true;
  });
};

/** On any other base, only the service's own keys count. */
const OWN_KEYS_ONLY: ServiceInheritDefaults = {
  tls: { ca: { inherit: false } },
  outboundProxy: { inherit: false },
};

export const resolveSecurityFeature = Effect.fnUntraced(function* (
  input: ResolveSecurityFeatureInput,
): Effect.fn.Return<
  { readonly id: typeof SECURITY_FEATURE_ID; readonly config: SecurityFeatureConfig },
  LandofileValidationError
> {
  const isLando = input.base === "lando";
  const inherit = resolveServiceInherit(
    input.service,
    ...(isLando ? input.serviceDefaults : [OWN_KEYS_ONLY]),
  );
  const localCaTrust = isLando && input.routeTrust.localCa;
  const landofileCaPaths = input.service.tls?.ca?.certs ?? [];
  const hasCaInputs =
    (inherit.tlsCa && input.networkPlan.caCertPaths.length > 0) || landofileCaPaths.length > 0;
  const proxy = inherit.outboundProxy
    ? { proxy: { ...input.networkPlan.proxy, noProxy: input.routeTrust.noProxy } }
    : {};
  if (!hasCaInputs) {
    return {
      id: SECURITY_FEATURE_ID,
      config: {
        injectCa: false,
        injectProxy: inherit.outboundProxy,
        localCaTrust,
        cas: [],
        ...proxy,
      },
    };
  }
  if (input.fileSystem === undefined || input.paths === undefined) {
    return yield* Effect.fail(
      validationError(
        input,
        "requires FileSystem and PathsService to materialize CA inputs. Restore the standard app runtime services and retry.",
      ),
    );
  }

  const cacheDirectory = join(input.paths.appCacheDir(input.appName, input.appRoot), "security");
  const globalCas = inherit.tlsCa ? input.globalCas : [];
  const projectCas = yield* loadProjectCas(input, cacheDirectory, landofileCaPaths);
  const cas = dedupeCas([...globalCas, ...projectCas]);
  yield* input.fileSystem
    .mkdir(cacheDirectory)
    .pipe(mapFailures((cause) => validationError(input, `could not create its app cache: ${cause.message}`)));
  for (const ca of projectCas.filter((candidate) => candidate.path.startsWith(cacheDirectory))) {
    yield* input.fileSystem
      // Any container user may read this certificate, so the umask cannot narrow it.
      .writeAtomic(ca.path, ca.pem, { mode: 0o644 })
      .pipe(
        mapFailures((cause) =>
          validationError(input, `could not materialize inline PEM input: ${cause.message}`),
        ),
      );
  }

  return {
    id: SECURITY_FEATURE_ID,
    config: {
      injectCa: cas.length > 0,
      injectProxy: inherit.outboundProxy,
      localCaTrust,
      cas: cas.map(({ path, digest }) => ({ path, digest })),
      ...proxy,
    },
  };
});
