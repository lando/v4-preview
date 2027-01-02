import type { ServiceConfig } from "@lando/sdk/schema";
import { PhpServiceConfig } from "@lando/sdk/schema/services/php";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";
import { UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import { ServiceConfigIssue, rootIdentity, serviceTypeResolve } from "./_feature-helpers.ts";
import { resolveWebroot } from "./_webroot.ts";
import { apacheGeneratedCertificateEndpoint } from "./apache-native-tls.ts";
import { SUPPORTED_PHP_VERSIONS, type SupportedPhpVersion, phpImageFor } from "./default-images.ts";
import { drupalLocalLauncher } from "./drupal-local-launcher.ts";
import { PHP_COMPOSER_CACHE } from "./php-composer-cache.ts";
import { resolvePhpComposerPackages } from "./php-composer-packages.ts";
import { phpComposerTooling } from "./php-composer-tooling.ts";
import { resolvePhpDbClient } from "./php-db-client.ts";
import { resolvePhpExtensions } from "./php-extensions.ts";
import { PHP_FEATURE_ID } from "./php-feature.ts";
import { phpIniDirectory } from "./php-ini-delivery.ts";
import { phpLocalLauncher } from "./php-local-launcher.ts";
import { assertPhpComposerCompatible, resolvePhpComposer } from "./php-prerequisites.ts";
import { PHP_RUNTIME_POLICY_KEY, resolvePhpRuntimePolicy } from "./php-runtime-policy.ts";
import { validatePhpIni } from "./php-settings.ts";
import { assertPhpViaKeys, phpListenPort, phpLogSources, phpPlannedPort, resolvePhpVia } from "./php-via.ts";
import { phpXdebugTooling, resolvePhpXdebug } from "./php-xdebug.ts";
import { phpXhprofStart, phpXhprofTooling, resolvePhpXhprof } from "./php-xhprof.ts";

export { SUPPORTED_PHP_VERSIONS, type SupportedPhpVersion } from "./default-images.ts";
export { PHP_BASELINE_STEP_ID } from "./php-baseline.ts";
export { PHP_COMPOSER_PACKAGES_STEP_ID } from "./php-composer-packages.ts";
export { PHP_EXTENSIONS_STEP_ID } from "./php-extensions.ts";
export { PHP_FEATURE_ID, phpServiceFeature } from "./php-feature.ts";
export {
  PHP_COMMON_EXTENSIONS,
  PHP_COMPOSER,
  PHP_COMPOSER_STEP_ID,
} from "./php-prerequisites.ts";
export { PHP_LISTENER } from "./php-via.ts";
export const APP_MOUNT_TARGET = "/app";
export const SUPPORTED_PHP_FRAMEWORKS = ["wordpress", "symfony", "none"] as const;
export type SupportedPhpFramework = (typeof SUPPORTED_PHP_FRAMEWORKS)[number];
const PhpFramework = Schema.Literals(SUPPORTED_PHP_FRAMEWORKS);
const PhpVersion = Schema.Literals(SUPPORTED_PHP_VERSIONS);
const PHP_ARTIFACTS = Object.fromEntries(
  SUPPORTED_PHP_VERSIONS.map((version) => [version, phpImageFor(version, "apache")]),
);

const validateFramework = (raw: string | undefined): SupportedPhpFramework => {
  const value = raw ?? "none";
  if (Schema.is(PhpFramework)(value)) return value;
  throw new ServiceConfigIssue(
    ["framework"],
    `Unsupported PHP framework "${value}".`,
    `Set framework to one of: ${SUPPORTED_PHP_FRAMEWORKS.join(", ")} (got ${value}), or remove framework: (PHP recipes configure webroot, tooling, and extensions directly).`,
  );
};

const validateVersion = (
  declaredType: string | undefined,
  fallback: SupportedPhpVersion,
): SupportedPhpVersion => {
  if (declaredType === undefined || !declaredType.startsWith("php:")) return fallback;
  const version = declaredType.slice("php:".length);
  if (Schema.is(PhpVersion)(version)) return version;
  throw new ServiceConfigIssue(
    ["type"],
    `Unsupported PHP version "${version}".`,
    `Set type to one of: ${SUPPORTED_PHP_VERSIONS.map((v) => `php:${v}`).join(", ")} (got php:${version}).`,
  );
};

const makePhpServiceType = (version: SupportedPhpVersion): ServiceType => ({
  id: `php:${version}`,
  name: `php:${version}`,
  base: "lando",
  extraArgsRemediation: (config) =>
    UNSUPPORTED_LAUNCHER_EXTRA_ARGS_REMEDIATION(
      config.via === "cli" ? "PHP CLI" : "PHP",
      config.via === "cli"
        ? "CLI mode keeps a keep-alive process; put flags in command: or remove extraArgs."
        : "Put flags in command: or configure via:/port:/webroot: settings.",
    ),
  plannedPort: phpPlannedPort,
  versions: SUPPORTED_PHP_VERSIONS,
  artifacts: PHP_ARTIFACTS,
  // Verified /etc/passwd in php:8.3-apache-bookworm and php:8.3-fpm-bookworm (linux/amd64):
  // configs sha256:8a992dacb2cb44f327c2f353176b825f52dec230383f37131db1c6cb9dda68a5
  // and sha256:7d56462eb335f178afb9536578454ea1bc7d30136ac2153df2632b86e420dd12.
  // www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin; image User and HOME are unset.
  // /var/www is 0755 root:root, so Lando prepares the passwd home for www-data in its derived image.
  identity: {
    ...rootIdentity({ "www-data": "/var/www" }),
    projectUser: { name: "www-data", uid: 33, gid: 33 },
    preparedHomes: ["www-data"],
  },
  schema: PhpServiceConfig,
  resolve: (input) =>
    serviceTypeResolve(`php:${version}`, `Failed to resolve php:${version}`, () => {
      const resolvedVersion = validateVersion(input.service.type, version);
      validateFramework(input.service.framework);
      const composer = resolvePhpComposer(input.service.composer);
      resolvePhpComposerPackages(input.service.composer);
      assertPhpComposerCompatible(resolvedVersion, input.service.composer);
      const via = resolvePhpVia(input.service.via);
      assertPhpViaKeys(via, input.service);
      const xdebug = resolvePhpXdebug(input.service.xdebug);
      resolvePhpDbClient(input.service.dbClient);
      const webroot = resolveWebroot("PHP", input.service.webroot, input.service.appMount);
      const allowOverride = input.service.allowOverride ?? false;
      const policy = resolvePhpRuntimePolicy(input.service, resolvedVersion, via);
      resolvePhpExtensions({ extensions: input.service.extensions, version: resolvedVersion, policy });
      validatePhpIni({ ini: input.service.ini, xdebug });
      const installsComposer = policy.artifactSource === "stock" && composer !== false;
      resolvePhpXhprof(input.service, policy);
      const xhprof = phpXhprofStart(input.service);
      const owned = via === "apache" && policy.processAuthority === "lando";
      const generatedCertificateEndpoint = apacheGeneratedCertificateEndpoint({
        plainPort: phpListenPort("apache", input.service.port),
        owned,
      });
      return {
        base: "lando" as const,
        launchers: { ":php-local": phpLocalLauncher, ":drupal-local": drupalLocalLauncher },
        normalizedConfig: {
          ...input.service,
          type: `php:${resolvedVersion}`,
          ...(installsComposer ? { storage: [PHP_COMPOSER_CACHE, ...(input.service.storage ?? [])] } : {}),
        } satisfies ServiceConfig,
        metadata: { [PHP_RUNTIME_POLICY_KEY]: policy },
        logSources: phpLogSources(policy.logMode),
        ...(generatedCertificateEndpoint === undefined ? {} : { generatedCertificateEndpoint }),
        features: [
          {
            id: PHP_FEATURE_ID,
            config: {
              allowOverride,
              version: resolvedVersion,
              via,
              webroot,
              policy,
              uploadDirs: input.service.uploadDirs ?? [],
            },
          },
          { id: "lando.env", config: { webroot } },
          { id: "lando.app-mount", config: { target: APP_MOUNT_TARGET, documentRoot: webroot } },
        ],
        tooling: {
          ...(installsComposer ? phpComposerTooling(input.name) : {}),
          ...(xdebug === false
            ? {}
            : phpXdebugTooling(
                input.name,
                via,
                xdebug.mode,
                phpIniDirectory(policy, input.service.environment),
              )),
          ...(xhprof === undefined
            ? {}
            : phpXhprofTooling(input.name, xhprof, { via, port: phpPlannedPort(input.service), webroot })),
        },
      };
    }),
});

export const php81ServiceType: ServiceType = makePhpServiceType("8.1");
export const php82ServiceType: ServiceType = makePhpServiceType("8.2");
export const php83ServiceType: ServiceType = makePhpServiceType("8.3");
export const php84ServiceType: ServiceType = makePhpServiceType("8.4");
export const php85ServiceType: ServiceType = makePhpServiceType("8.5");
export const php86ServiceType: ServiceType = makePhpServiceType("8.6");
