import { PortablePath } from "@lando/sdk/schema";
import type { ServiceFeatureContext, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

export const LANDO_SECURITY_FEATURE_ID = "lando.security" as const;
export const LANDO_SECURITY_FEATURE_PRIORITY = 1100;

const CA_BUNDLE_PATH = "/etc/lando/certs/ca-bundle.pem" as const;
const CA_DIRECTORY_PATH = "/etc/lando/certs" as const;
const CA_TRUST_INPUT_DIRECTORY = "/usr/local/share/ca-certificates" as const;
const INJECTED_CA_FILES = `${CA_TRUST_INPUT_DIRECTORY}/lando-*.crt` as const;
/** The consolidated bundle each distribution's trust-store tool maintains. */
const SYSTEM_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Alpine, Arch
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", // Fedora, RHEL
  "/etc/ssl/ca-bundle.pem", // openSUSE
] as const;
// Prints each certificate once: the trust-store tool usually copies the injected CAs into the system bundle.
const UNIQUE_CERTIFICATES_AWK =
  '{sub(/\\r$/,"")} /-----BEGIN CERTIFICATE-----/{n=0;k="";c=1} c{l[n++]=$0;k=k $0} /-----END CERTIFICATE-----/{if(c&&!s[k]++)for(i=0;i<n;i++)print l[i];c=0}';
// SSL_CERT_FILE and REQUESTS_CA_BUNDLE replace a tool's default roots, so the bundle they name carries
// the image's public roots as well as the injected CAs. An image with no system bundle has no public
// roots to keep; a system bundle that is present but unreadable fails the build instead.
const TRUST_STORE_COMMAND = [
  "set -e",
  `mkdir -p ${CA_DIRECTORY_PATH}`,
  `if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates; elif command -v update-ca-trust >/dev/null 2>&1; then mkdir -p /etc/pki/ca-trust/source/anchors && cp ${INJECTED_CA_FILES} /etc/pki/ca-trust/source/anchors/ && update-ca-trust extract; else echo 'No supported CA trust-store installer found.' >&2; exit 1; fi`,
  `roots=; for bundle in ${SYSTEM_CA_BUNDLES.join(" ")}; do if [ -e "$bundle" ] || [ -L "$bundle" ]; then roots=$bundle; break; fi; done`,
  `if [ -z "$roots" ]; then echo 'No system CA bundle found; ${CA_BUNDLE_PATH} holds only the injected CAs.' >&2; fi`,
  `awk '${UNIQUE_CERTIFICATES_AWK}' \${roots:+"$roots"} ${INJECTED_CA_FILES} > ${CA_BUNDLE_PATH}`,
].join("; ");

const CaDescriptor = Schema.Struct({
  path: Schema.String,
  digest: Schema.String.pipe(
    Schema.check(
      Schema.isPattern(/^[0-9a-f]{64}$/u, { message: "Expected a lowercase SHA-256 hex digest." }),
    ),
  ),
});

const ProxyConfig = Schema.Struct({
  http: Schema.optionalKey(Schema.String),
  https: Schema.optionalKey(Schema.String),
  noProxy: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.sync(() => []))),
});

const LandoSecurityFeatureConfigSchema = Schema.Struct({
  injectCa: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.sync(() => true))),
  injectProxy: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.sync(() => false))),
  cas: Schema.Array(CaDescriptor).pipe(Schema.withDecodingDefaultKey(Effect.sync(() => []))),
  proxy: Schema.optionalKey(ProxyConfig),
});
type LandoSecurityFeatureConfig = typeof LandoSecurityFeatureConfigSchema.Type;

const applyCaIntent = (ctx: ServiceFeatureContext, config: LandoSecurityFeatureConfig): void => {
  if (!config.injectCa || config.cas.length === 0) return;

  for (const ca of config.cas) {
    ctx.addMount({
      type: "bind",
      source: ca.path,
      target: PortablePath.make(`${CA_TRUST_INPUT_DIRECTORY}/lando-${ca.digest}.crt`),
      readOnly: true,
    });
  }

  ctx.addEnv("NODE_EXTRA_CA_CERTS", CA_BUNDLE_PATH);
  if (ctx.serviceType === "python:3.12") {
    ctx.addEnv("REQUESTS_CA_BUNDLE", CA_BUNDLE_PATH);
    if (ctx.normalizedConfig.environment?.SSL_CERT_FILE === undefined) {
      ctx.addEnv("SSL_CERT_FILE", CA_BUNDLE_PATH);
    }
  } else {
    ctx.addEnv("SSL_CERT_FILE", CA_BUNDLE_PATH);
  }
  ctx.addEnv("SSL_CERT_DIR", CA_DIRECTORY_PATH);
  ctx.addEnv("LANDO_CA_CERT", CA_BUNDLE_PATH);
  ctx.addEnv("LANDO_CA_BUNDLE", CA_BUNDLE_PATH);
  ctx.addEnv("LANDO_CA_DIR", CA_DIRECTORY_PATH);
  ctx.addBuildStep({
    id: "lando.security:trust-store",
    phase: "build",
    command: TRUST_STORE_COMMAND,
    user: "root",
    buildKeyInputs: { caDigests: config.cas.map((ca) => ca.digest).sort() },
    caFiles: config.cas.map((ca) => ({
      path: ca.path,
      digest: ca.digest,
      archiveName: `lando-${ca.digest}.crt`,
    })),
  });
};

const applyProxyIntent = (ctx: ServiceFeatureContext, config: LandoSecurityFeatureConfig): void => {
  if (!config.injectProxy || config.proxy === undefined) return;

  if (config.proxy.http !== undefined) ctx.addEnv("HTTP_PROXY", config.proxy.http);
  if (config.proxy.https !== undefined) ctx.addEnv("HTTPS_PROXY", config.proxy.https);
  ctx.addEnv("NO_PROXY", config.proxy.noProxy.join(","));
};

export const landoSecurityFeature: ServiceFeatureDefinition = {
  id: LANDO_SECURITY_FEATURE_ID,
  schema: LandoSecurityFeatureConfigSchema as Schema.Codec<unknown>,
  priority: LANDO_SECURITY_FEATURE_PRIORITY,
  apply: (ctx) =>
    Effect.sync(() => {
      const config = ctx.config as LandoSecurityFeatureConfig;
      applyCaIntent(ctx, config);
      applyProxyIntent(ctx, config);
    }),
};
