import {
  ARTIFACT_REFRESH_EXTENSION,
  DEBUGGER_HOST_ALIAS,
  HOST_GATEWAY_TARGET,
  STOCK_TAG_REFRESH_AFTER_MS,
} from "@lando/sdk/schema";
import type { ServiceFeatureContext, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Effect, Schema, absurd } from "effect";
import { addEnvRecord, serviceFeatureApply, serviceFeatureValidateEffective } from "./_feature-helpers.ts";
import { addInlineFileMounts } from "./_inline-mounts.ts";
import {
  assertListenerConfig,
  imageAuthority,
  launcherAuthority,
  servicePortEndpoints,
} from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { tcpProbe } from "./_tcp-probe.ts";
import { addProjectCommandPath } from "./_volume-helpers.ts";
import {
  DEBIAN_APACHE_PORTS_CONF_PATH,
  apacheDebianSslBuildStep,
  apacheListenBuildStep,
  authoredListenPort,
} from "./apache.ts";
import { generatedHttpsEndpoint, nativeTlsEligible, nativeTlsListener } from "./apache-native-tls.ts";
import { PHP_SECURITY_SUPPORT_THROUGH, SUPPORTED_PHP_VERSIONS } from "./default-images.ts";
import { landoErrorPageFiles } from "./http-errors.ts";
import { phpBaselineBuildStep } from "./php-baseline.ts";
import { PHP_COMPOSER_CACHE } from "./php-composer-cache.ts";
import { phpExtensionListFile } from "./php-composer-extension-hint.ts";
import { phpComposerPackagesBuildStep, resolvePhpComposerPackages } from "./php-composer-packages.ts";
import { phpExtensionsBuildStep, resolvePhpExtensions } from "./php-extensions.ts";
import { phpIniDirectory, scanPhpIniDirectory } from "./php-ini-delivery.ts";
import { PHP_COMPOSER_STEP_ID, phpPrerequisiteBuildSteps, resolvePhpComposer } from "./php-prerequisites.ts";
import { PhpRuntimePolicy } from "./php-runtime-policy.ts";
import { addPhpConfigFileMount, hasPhpIniFiles, phpIniMount, phpIniWarnings } from "./php-settings.ts";
import {
  PHP_CLI_KEEP_ALIVE,
  PHP_LISTENERS,
  apacheDefaultSiteRemovalBuildStep,
  apacheStartCommand,
  fpmStartCommand,
  phpServingMode,
} from "./php-via.ts";
import { PHP_WP_CLI_APACHE_CONFIG, PHP_WP_CLI_STEP } from "./php-wp-cli.ts";
import { phpXdebugBuildStep, phpXdebugConfigEnv, resolvePhpXdebug } from "./php-xdebug.ts";
import { phpXhprofMounts, phpXhprofStart, resolvePhpXhprof } from "./php-xhprof.ts";
import { uploadDirWarnings } from "./upload-dirs.ts";

export const PHP_FEATURE_ID = "service-lando.php";
export const PHP_FEATURE_PRIORITY = 600;
const PhpFeatureConfig = Schema.Struct({
  allowOverride: Schema.Boolean,
  version: Schema.Literals(SUPPORTED_PHP_VERSIONS),
  via: Schema.Literals(["apache", "fpm", "cli"]),
  webroot: Schema.String,
  uploadDirs: Schema.optionalKey(Schema.Array(Schema.String)),
  policy: PhpRuntimePolicy,
});

const applyPhpFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const { allowOverride, version, via, webroot, policy, uploadDirs } = Schema.decodeUnknownSync(
    PhpFeatureConfig,
  )(ctx.config);
  const mode = phpServingMode(via, authoredListenPort(service.port));
  if (mode.listener !== undefined) {
    assertListenerConfig(service, mode.via === "fpm" ? PHP_LISTENERS.fpm : PHP_LISTENERS.apache);
  }
  if (policy.reference !== undefined) ctx.setArtifact({ kind: "ref", ref: policy.reference });
  const stock = policy.artifactSource === "stock";
  if (stock) {
    addProjectCommandPath(ctx, ["vendor/bin", "bin"]);
    ctx.addExtension(ARTIFACT_REFRESH_EXTENSION, { afterMs: STOCK_TAG_REFRESH_AFTER_MS });
    // Evaluate support when the cached plan runs.
    ctx.addExtension("@lando/php-security-support", PHP_SECURITY_SUPPORT_THROUGH);
  }
  const iniDirectory = phpIniDirectory(policy, service.environment);
  const xdebug = resolvePhpXdebug(service.xdebug);
  const composerRelease = resolvePhpComposer(service.composer);
  if (stock && composerRelease !== false) {
    const { store, target, readOnly } = PHP_COMPOSER_CACHE;
    ctx.addStorage({ store, target, readOnly }, { owner: "each-writer" });
    // The Composer launcher gives each writer its own directory below this root.
    if (service.environment?.COMPOSER_CACHE_DIR === undefined) ctx.addEnv("COMPOSER_CACHE_DIR", target);
    addInlineFileMounts(ctx, [phpExtensionListFile(version)]);
  }
  if (stock) {
    ctx.addBuildStep(phpBaselineBuildStep());
    for (const step of phpPrerequisiteBuildSteps(version, service.composer)) ctx.addBuildStep(step);
    // Ahead of Xdebug, Composer packages and authored steps, which can all rely on the extensions.
    const extensions = phpExtensionsBuildStep(version, [
      ...resolvePhpExtensions({ extensions: service.extensions, version, policy }),
      ...resolvePhpXhprof(service, policy),
    ]);
    if (extensions !== undefined) ctx.addBuildStep(extensions);
    if (service.framework === "wordpress") {
      ctx.addBuildStep(PHP_WP_CLI_STEP);
      addEnvRecord(ctx, { WP_CLI_ALLOW_ROOT: "1" });
      // WP-CLI pipes help through `less`, which the image does not have, and prints nothing without it.
      if (service.environment?.PAGER === undefined) ctx.addEnv("PAGER", "cat");
    }
    if (xdebug !== false) ctx.addBuildStep(phpXdebugBuildStep(version, xdebug, iniDirectory));
  }
  const packages = phpComposerPackagesBuildStep(resolvePhpComposerPackages(service.composer), {
    dependsOnComposerStep: stock && composerRelease !== false,
    composerStepId: PHP_COMPOSER_STEP_ID,
  });
  if (packages !== undefined) ctx.addBuildStep(packages);
  // `xdebug:` and `lando xdebug on|off` write their settings to the same directory.
  if (hasPhpIniFiles(service) || xdebug !== false) {
    scanPhpIniDirectory(ctx, iniDirectory);
    addPhpConfigFileMount(ctx, iniDirectory);
    const iniMount = phpIniMount(service.ini, iniDirectory, ctx.authoredMounts);
    if (iniMount !== undefined) ctx.addMount(iniMount);
  }
  const xhprof = phpXhprofStart(service);
  if (xhprof !== undefined) {
    for (const mount of phpXhprofMounts(xhprof, ctx.authoredMounts)) ctx.addMount(mount);
  }
  if (xdebug !== false) {
    addEnvRecord(ctx, phpXdebugConfigEnv());
    ctx.addHostAlias({ hostname: DEBUGGER_HOST_ALIAS, ip: HOST_GATEWAY_TARGET });
  }
  switch (mode.via) {
    case "apache":
      ctx.addEnv("APACHE_DOCUMENT_ROOT", webroot);
      if (policy.processAuthority === "lando") {
        const nativeTls = nativeTlsEligible({ owned: true, config: service });
        ctx.addBuildStep(apacheDefaultSiteRemovalBuildStep());
        addInlineFileMounts(ctx, landoErrorPageFiles());
        if (service.framework === "wordpress" && service.environment?.WP_CLI_CONFIG_PATH === undefined) {
          for (const path of addInlineFileMounts(ctx, [PHP_WP_CLI_APACHE_CONFIG]))
            ctx.addEnv("WP_CLI_CONFIG_PATH", path);
        }
        if (mode.authoredApachePort !== undefined)
          ctx.addBuildStep(apacheListenBuildStep(DEBIAN_APACHE_PORTS_CONF_PATH));
        if (nativeTls) ctx.addBuildStep(apacheDebianSslBuildStep());
        ctx.setCommand([
          ...apacheStartCommand(
            webroot,
            allowOverride,
            mode.authoredApachePort,
            service.user === undefined,
            uploadDirs,
            nativeTls
              ? nativeTlsListener({
                  plainPort: mode.listener.port,
                  serviceName: ctx.serviceName,
                  appName: ctx.appName,
                  appRoot: ctx.appRoot,
                })
              : undefined,
            service.framework === "symfony" ? "/index.php" : undefined,
          ),
          ...(service.environment?.BACKDROP_SETTINGS === undefined
            ? []
            : ["-c", "PassEnv BACKDROP_SETTINGS"]),
        ]);
      }
      break;
    case "fpm":
      if (policy.processAuthority === "lando")
        ctx.setCommand(fpmStartCommand(mode.listener.port, service.user === undefined));
      break;
    case "cli":
      if (policy.processAuthority === "lando") ctx.setCommand([...PHP_CLI_KEEP_ALIVE]);
      break;
    default:
      absurd(mode);
  }
  if (mode.listener !== undefined) {
    ctx.setHealthcheck(tcpProbe(mode.listener.port, 10));
    const contract = mode.via === "fpm" ? PHP_LISTENERS.fpm : PHP_LISTENERS.apache;
    switch (policy.processAuthority) {
      case "authored":
        ctx.setListenerAuthority(launcherAuthority(contract, mode.listener.port));
        break;
      case "image-default":
        ctx.setListenerAuthority(imageAuthority(contract, mode.listener.port));
        break;
      case "lando":
        break;
      default:
        absurd(policy.processAuthority);
    }
  }
  applyAuthoredProcessFields(ctx, ["user", "command", "entrypoint"]);
  ctx.addExtension("lando-service-php", { allowOverride, webroot, version, via });
};

export const phpServiceFeature: ServiceFeatureDefinition = {
  id: PHP_FEATURE_ID,
  schema: PhpFeatureConfig,
  priority: PHP_FEATURE_PRIORITY,
  validateEffective: serviceFeatureValidateEffective(PHP_FEATURE_ID, (ctx) => {
    const { webroot, via, policy } = Schema.decodeUnknownSync(PhpFeatureConfig)(ctx.config);
    const service = ctx.normalizedConfig;
    const protectsUploads = via === "apache" && policy.processAuthority === "lando";
    return {
      handledServiceFields: [
        "ini",
        "configFiles.php",
        "extensions",
        "xhprof",
        "framework",
        ...(webroot.length > 0 ? ["webroot" as const] : []),
        ...(protectsUploads ? (["uploadDirs", "allowOverride"] as const) : []),
      ],
      warnings: [
        ...(via === "cli" ? [] : phpIniWarnings(service, policy)),
        ...(protectsUploads ? uploadDirWarnings(service, webroot) : []),
      ],
    };
  }),
  declareEndpoints: (ctx) =>
    Effect.sync(() => {
      const { via, policy } = Schema.decodeUnknownSync(PhpFeatureConfig)(ctx.config);
      const { listener } = phpServingMode(via, authoredListenPort(ctx.normalizedConfig.port));
      if (listener === undefined) return [];
      const endpoints = servicePortEndpoints(ctx, listener);
      const owned = via === "apache" && policy.processAuthority === "lando";
      return nativeTlsEligible({ owned, config: ctx.normalizedConfig })
        ? [...endpoints, generatedHttpsEndpoint({ serviceName: ctx.serviceName, plainPort: listener.port })]
        : endpoints;
    }),
  apply: serviceFeatureApply(PHP_FEATURE_ID, "service-lando.php failed to apply", applyPhpFeature),
};
