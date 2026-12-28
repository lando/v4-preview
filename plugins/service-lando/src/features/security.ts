import { proxyVariables } from "@lando/sdk/network-trust";
import { PortablePath } from "@lando/sdk/schema";
import type { ServiceFeatureContext, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { SUPPORTED_PYTHON_VERSIONS } from "../services/python.ts";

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
/** Installs CA files already placed in the trust input directory, when the image has a trust-store tool. */
const installTrustStore = (files: string): string =>
  `if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates; elif command -v update-ca-trust >/dev/null 2>&1; then mkdir -p /etc/pki/ca-trust/source/anchors && cp ${files} /etc/pki/ca-trust/source/anchors/ && update-ca-trust extract; else echo 'This image has no trust-store tool; its clients trust the CA through SSL_CERT_FILE only.' >&2; fi`;
const CA_HOOK_DIRECTORY = "/etc/ca-certificates/update.d" as const;
const CA_BUNDLE_HOOK = `${CA_HOOK_DIRECTORY}/lando-bundle` as const;
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
// SSL_CERT_FILE and REQUESTS_CA_BUNDLE replace a tool's default roots, so the bundle they name carries
// the image's public roots as well as the injected CAs. An image with no system bundle has no public
// roots to keep; a system bundle that is present but unreadable fails the build instead.
const WRITE_CA_BUNDLE = [
  "set -e",
  `roots=; for bundle in ${SYSTEM_CA_BUNDLES.join(" ")}; do if [ -e "$bundle" ] || [ -L "$bundle" ]; then roots=$bundle; break; fi; done`,
  `if [ -z "$roots" ]; then echo 'No system CA bundle found; ${CA_BUNDLE_PATH} holds only the injected CAs.' >&2; fi`,
  `awk '${UNIQUE_CERTIFICATES_AWK}' \${roots:+"$roots"} ${INJECTED_CA_FILES} > ${CA_BUNDLE_PATH}.lando-new`,
  `mv ${CA_BUNDLE_PATH}.lando-new ${CA_BUNDLE_PATH}`,
].join("; ");
// The step runs before the image's packages are installed, so a later `ca-certificates` install can
// bring the public roots. Debian's and Alpine's update-ca-certificates run every hook in this
// directory each time they rewrite the system bundle, and that install runs the tool.
const TRUST_STORE_COMMAND = [
  "set -e",
  `mkdir -p ${CA_DIRECTORY_PATH} ${CA_HOOK_DIRECTORY}`,
  `printf '%s\\n' '#!/bin/sh' ${shellQuote(WRITE_CA_BUNDLE)} > ${CA_BUNDLE_HOOK}`,
  `chmod 755 ${CA_BUNDLE_HOOK}`,
  installTrustStore(INJECTED_CA_FILES),
  CA_BUNDLE_HOOK,
].join("; ");

/** The copy of the local Lando root that planning binds into every service of an app that trusts it. */
const LOCAL_CA_PATH = `${CA_DIRECTORY_PATH}/lando-local-ca.pem` as const;
const LOCAL_CA_TRUST_INPUT = `${CA_TRUST_INPUT_DIRECTORY}/lando-local-ca.crt` as const;
// Runs in the created container, so the root never enters an image. It installs the mounted root the
// way the build step installs injected CAs, and adds it to the injected bundle when the image has one,
// because SSL_CERT_FILE and REQUESTS_CA_BUNDLE name that bundle instead of the system store. An image
// with neither that bundle nor a trust-store tool has nothing to update; the mount and variables are all
// it gets, so the step succeeds there and only a failed install fails it.
const LOCAL_CA_TRUST_COMMAND = [
  "set -e",
  `[ -f ${CA_BUNDLE_PATH} ] || command -v update-ca-certificates >/dev/null 2>&1 || command -v update-ca-trust >/dev/null 2>&1 || exit 0`,
  `mkdir -p ${CA_TRUST_INPUT_DIRECTORY}`,
  `cp ${LOCAL_CA_PATH} ${LOCAL_CA_TRUST_INPUT}`,
  installTrustStore(LOCAL_CA_TRUST_INPUT),
  `if [ -f ${CA_BUNDLE_PATH} ]; then awk '${UNIQUE_CERTIFICATES_AWK}' ${CA_BUNDLE_PATH} ${LOCAL_CA_PATH} > ${CA_BUNDLE_PATH}.lando-new && mv ${CA_BUNDLE_PATH}.lando-new ${CA_BUNDLE_PATH}; fi`,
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
  /** The app serves HTTPS routes or generated leaves, so planning binds the local Lando root here. */
  localCaTrust: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.sync(() => false))),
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

  const isPython = SUPPORTED_PYTHON_VERSIONS.some((version) => ctx.serviceType === `python:${version}`);
  const environment = {
    NODE_EXTRA_CA_CERTS: CA_BUNDLE_PATH,
    SSL_CERT_FILE: CA_BUNDLE_PATH,
    SSL_CERT_DIR: CA_DIRECTORY_PATH,
    LANDO_CA_CERT: CA_BUNDLE_PATH,
    LANDO_CA_BUNDLE: CA_BUNDLE_PATH,
    LANDO_CA_DIR: CA_DIRECTORY_PATH,
    ...(isPython ? { REQUESTS_CA_BUNDLE: CA_BUNDLE_PATH } : {}),
  };
  for (const [name, value] of Object.entries(environment)) {
    if (
      name === "SSL_CERT_FILE" &&
      isPython &&
      ctx.normalizedConfig.environment?.SSL_CERT_FILE !== undefined
    ) {
      continue;
    }
    ctx.addEnv(name, value);
  }
  ctx.addBuildStep({
    id: "lando.security:trust-store",
    phase: "build",
    command: TRUST_STORE_COMMAND,
    user: "root",
    laterStepEnvironment: environment,
    buildKeyInputs: { caDigests: config.cas.map((ca) => ca.digest).sort() },
    caFiles: config.cas.map((ca) => ({
      path: ca.path,
      digest: ca.digest,
      archiveName: `lando-${ca.digest}.crt`,
    })),
  });
};

const applyLocalCaIntent = (ctx: ServiceFeatureContext, config: LandoSecurityFeatureConfig): void => {
  if (!config.localCaTrust) return;
  ctx.addBuildStep({
    id: "lando.security:local-ca-trust",
    phase: "app",
    command: ["sh", "-c", LOCAL_CA_TRUST_COMMAND],
    user: "root",
    advisory: {
      code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED",
      message: `Service ${ctx.serviceName} could not add the local Lando CA to its system trust store.`,
      remediation: `Clients in ${ctx.serviceName} that read the system trust store reject the app's HTTPS URLs. Read the trust-store error with \`lando logs --build\`, give the image a writable root filesystem, or point each client at $LANDO_LOCAL_CA_CERT (curl --cacert "$LANDO_LOCAL_CA_CERT"). Lando tries again on the next start.`,
    },
  });
};

const applyProxyIntent = (ctx: ServiceFeatureContext, config: LandoSecurityFeatureConfig): void => {
  if (!config.injectProxy || config.proxy === undefined) return;

  const authored = Object.keys(ctx.normalizedConfig.environment ?? {});
  const variables = proxyVariables(config.proxy, authored);
  for (const [name, value] of Object.entries(variables)) ctx.addEnv(name, value);
  // Node ignores proxy variables unless it is told to read them; releases without the switch ignore it.
  if (
    (ctx.serviceType === "node" || ctx.serviceType.startsWith("node:")) &&
    (variables.HTTP_PROXY !== undefined || variables.HTTPS_PROXY !== undefined) &&
    !authored.includes("NODE_USE_ENV_PROXY")
  ) {
    ctx.addEnv("NODE_USE_ENV_PROXY", "1");
  }
};

export const landoSecurityFeature: ServiceFeatureDefinition = {
  id: LANDO_SECURITY_FEATURE_ID,
  schema: LandoSecurityFeatureConfigSchema as Schema.Codec<unknown>,
  priority: LANDO_SECURITY_FEATURE_PRIORITY,
  apply: (ctx) =>
    Effect.sync(() => {
      const config = ctx.config as LandoSecurityFeatureConfig;
      applyCaIntent(ctx, config);
      applyLocalCaIntent(ctx, config);
      applyProxyIntent(ctx, config);
    }),
};
