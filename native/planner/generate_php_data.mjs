// Generates the PHP family data and verbatim assets from the reference service modules.
// Run from the repository root: bun native/planner/generate_php_data.mjs [--write]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  PHP_SECURITY_SUPPORT_THROUGH,
  PHP_VIA_MODES,
  SUPPORTED_PHP_VERSIONS,
  phpImageFor,
} from "../../plugins/service-lando/src/services/default-images.ts";
import {
  PHP_BASELINE_INI_PATH,
  PHP_BASELINE_STEP_ID,
  phpBaselineBuildStep,
  renderPhpBaselineIni,
} from "../../plugins/service-lando/src/services/php-baseline.ts";
import {
  PHP_COMPOSER,
  PHP_COMPOSER_MAJORS,
  PHP_COMPOSER_RELEASES,
  PHP_COMPOSER_STEP_ID,
  PHP_PREREQUISITES_STEP_ID,
  phpComposerCommand,
  phpPrerequisiteBuildSteps,
  phpPrerequisitesBuildKeyInputs,
  phpPrerequisitesCommand,
} from "../../plugins/service-lando/src/services/php-prerequisites.ts";
import {
  PHP_COMPOSER_CACHE,
  PHP_COMPOSER_CACHE_TARGET,
  PHP_COMPOSER_LAUNCHER,
  PHP_COMPOSER_PHAR,
} from "../../plugins/service-lando/src/services/php-composer-cache.ts";
import {
  PHP_EXTENSION_NAMES,
  PHP_EXTENSION_RECIPES,
  installablePhpExtensions,
  phpExtensionSource,
  phpLoadedExtensions,
} from "../../plugins/service-lando/src/services/php-extension-catalog.ts";
import { PHP_EXTENSIONS_STEP_ID } from "../../plugins/service-lando/src/services/php-extensions.ts";
import { PHP_COMPOSER_PACKAGES_STEP_ID } from "../../plugins/service-lando/src/services/php-composer-packages.ts";
import {
  PHP_XDEBUG_CLIENT_HOST,
  PHP_XDEBUG_INI,
  PHP_XDEBUG_PORT,
  phpXdebugBuildStep,
  phpXdebugTooling,
} from "../../plugins/service-lando/src/services/php-xdebug.ts";
import { phpLocalLauncher } from "../../plugins/service-lando/src/services/php-local-launcher.ts";
import { drupalLocalLauncher } from "../../plugins/service-lando/src/services/drupal-local-launcher.ts";
import { PHP_WP_CLI_APACHE_CONFIG, PHP_WP_CLI_STEP } from "../../plugins/service-lando/src/services/php-wp-cli.ts";
import {
  PHP_FPM_LOG_SOURCES,
  PHP_APACHE_LOG_SOURCES,
  PHP_CLI_KEEP_ALIVE,
  PHP_FPM_CONFIG_PATH,
  apacheDefaultSiteRemovalBuildStep,
  windowsBindWorkerIdentity,
} from "../../plugins/service-lando/src/services/php-via.ts";
import {
  APACHE_TLS_FALLBACK_PORT,
  APACHE_TLS_PORT,
  apacheTlsDirectives,
  generatedTlsEndpointName,
  generatedTlsListenerPort,
  plainListenerCanonicalDirectives,
} from "../../plugins/service-lando/src/services/apache-native-tls.ts";
import {
  APACHE_LISTEN_BUILD_STEP_ID,
  APACHE_SSL_PORTS_BUILD_STEP_ID,
  DEBIAN_APACHE_PORTS_CONF_PATH,
  apacheDebianSslBuildStep,
  apacheListenBuildStep,
  apacheRewriteModuleBuildStep,
  apacheSslModuleBuildStep,
  HTTPD_CONF_PATH,
} from "../../plugins/service-lando/src/services/apache.ts";
import {
  apacheErrorPageDirectives,
  landoErrorPageFiles,
} from "../../plugins/service-lando/src/services/http-errors.ts";
import { apacheHiddenPathDirectives } from "../../plugins/service-lando/src/services/http-hidden-paths.ts";
import { caddyLauncherCommand, renderCaddyfile } from "../../plugins/service-lando/src/services/caddy-config.ts";
import { PHP_CONFIG_FILE_PATH, PHP_SETTINGS_INI_PATH } from "../../plugins/service-lando/src/services/php-settings.ts";
import { DEBUGGER_HOST_ALIAS, HOST_GATEWAY_TARGET, STOCK_TAG_REFRESH_AFTER_MS } from "../../sdk/src/schema/index.ts";
import { PHP_DB_CLIENT_VERSIONS } from "../../plugins/service-lando/src/services/php-db-client.ts";
import { phpDbClientBuildStepsForSources } from "../../plugins/service-lando/src/services/php-db-client-sources.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "php_generated.blood");

function literal(value) {
  return JSON.stringify(value).replaceAll("$", () => "$$");
}
function jsonBlood(value) {
  if (typeof value === "string") return `json_str(${literal(value)})`;
  if (typeof value === "boolean") return `json_bool(${value})`;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) throw new Error(`unsupported json number ${value}`);
    return `json_u64(${value}u64)`;
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      return `json_str_array([${value.map((item) => literal(item)).join(", ")}])`;
    }
    return `json_array([${value.map((item) => jsonBlood(item)).join(", ")}])`;
  }
  if (value && typeof value === "object") {
    return `json_object([${Object.entries(value)
      .map(([key, item]) => `(${literal(key)}, ${jsonBlood(item)})`)
      .join(", ")}])`;
  }
  throw new Error(`unsupported json ${JSON.stringify(value)}`);
}
function raw(text) {
  if (text.includes('"####')) throw new Error("Raw string delimiter collision");
  return `r####"${text}"####`;
}
function vector(xs) {
  return `[${xs.map((x) => literal(x)).join(", ")}]`;
}
function strArray(xs) {
  return vector(xs);
}
function lines(text) {
  return text.split("\n");
}
function rawLines(name, text) {
  return `pub fn ${name}() -> str { ${raw(text)} }`;
}
function whatLines(name, xs) {
  return `pub fn ${name}() -> Vec<str> { ${vector(xs)} }`;
}

const xdebugPins = (
  await import("../../plugins/service-lando/src/services/php-xdebug-pins.json", { with: { type: "json" } })
).default;
const versionRows = SUPPORTED_PHP_VERSIONS.map((version) =>
  [
    "PhpVersionInfo {",
    `version: ${literal(version)},`,
    `apache_image: ${literal(phpImageFor(version, "apache"))},`,
    `fpm_image: ${literal(phpImageFor(version, "fpm"))},`,
    `cli_image: ${literal(phpImageFor(version, "cli"))},`,
    `security_until: ${literal(PHP_SECURITY_SUPPORT_THROUGH[version])},`,
    "}",
  ].join(" "),
);
const composerReleases = Object.values(PHP_COMPOSER_RELEASES).map(
  (release) =>
    `PhpComposerRelease { version: ${literal(release.version)}, sha256: ${literal(release.sha256)}, url: ${literal(release.url)} }`,
);
const extensionRecipes = PHP_EXTENSION_NAMES.map((name) => {
  const recipe = PHP_EXTENSION_RECIPES[name];
  const configures = SUPPORTED_PHP_VERSIONS.map(
    (version) => `(${literal(version)}, ${vector(recipe.configure?.(version) ?? [])})`,
  );
  const releases = [];
  const seen = new Set();
  for (const version of SUPPORTED_PHP_VERSIONS) {
    const source = phpExtensionSource(name, version);
    if (source?.kind !== "pecl") continue;
    const release = source.release;
    const key = `${release.version}\u{0}${release.url}\u{0}${release.sha256}`;
    if (seen.has(key)) continue;
    seen.add(key);
    releases.push(
      `PhpExtensionRelease { version: ${literal(release.version)}, url: ${literal(release.url)}, sha256: ${literal(release.sha256)}, php: ${vector(release.php)} }`,
    );
  }
  const integrates = Object.entries(recipe.integrates ?? {}).map(
    ([other, flag]) => `(${literal(other)}, ${literal(flag)})`,
  );
  return `        PhpExtensionRecipe {
            name: ${literal(name)},
            apt: ${vector(recipe.apt ?? [])},
            core: ${vector(recipe.core ?? [])},
            needs: ${vector(recipe.requires ?? [])},
            integrates: [${integrates.join(", ")}],
            source_dir: ${recipe.sourceDir === undefined ? ".None" : `.Some(${literal(recipe.sourceDir)})`},
            configures: [${configures.join(", ")}],
            releases: [${releases.join(", ")}],
        },`;
});
const loadedByVersion = SUPPORTED_PHP_VERSIONS.map(
  (version) => `${literal(version)} => ${vector([...phpLoadedExtensions(version)])},`,
);
const installableByVersion = SUPPORTED_PHP_VERSIONS.map(
  (version) => `${literal(version)} => ${vector(installablePhpExtensions(version))},`,
);
const composerMajorRows = Object.entries(PHP_COMPOSER_MAJORS).map(
  ([major, version]) => `(${literal(major)}, ${literal(version)})`,
);
const prereqSteps = SUPPORTED_PHP_VERSIONS.map((version) => {
  const basic = phpPrerequisitesBuildKeyInputs(version);
  return `        ${literal(version)} => .Some(PhpPrerequisites { apt: ${vector(basic.aptPackages)}, extensions: ${vector(basic.extensions)}, command: ${literal(phpPrerequisitesCommand(version))} }),`;
});
const composerCommands = SUPPORTED_PHP_VERSIONS.map(
  (version) => `${literal(version)} => .Some(${vector(phpComposerCommand(version))}),`,
);
const baseline = phpBaselineBuildStep();
const baselineKey = baseline.buildKeyInputs.phpBaseline;
const xdebugStep = (version) => {
  const step = phpXdebugBuildStep(version, { mode: "__LANDO_XDEBUG_MODE__" });
  const command = step.command.replaceAll("__LANDO_XDEBUG_MODE__", "{{MODE}}");
  const acquisition = step.acquisitions[0];
  const inputs = step.buildKeyInputs.xdebug;
  return `        ${literal(version)} => .Some(PhpXdebugStep {
            command: ${literal(command)},
            version: ${literal(inputs.version)},
            url: ${literal(acquisition.url)},
            sha256: ${literal(acquisition.sha256)},
            php_version: ${literal(version)},
            context_name: ${literal(acquisition.contextName)},
            tarball_path: ${literal(acquisition.path)},
        }),`;
};
const xdebugScripts = PHP_VIA_MODES.map((via) => {
  const tasks = phpXdebugTooling("__LANDO_SERVICE__", via, "__LANDO_XDEBUG_MODE__");
  const script = tasks.xdebug.cmd[2]
    .replaceAll("__LANDO_SERVICE__", "{{SERVICE}}")
    .replaceAll("__LANDO_XDEBUG_MODE__", "{{MODE}}");
  return `        ${literal(via)} => .Some(${literal(script)}),`;
});
const wpCli = PHP_WP_CLI_STEP;
const wpCliAcquisition = wpCli.acquisitions[0];
const wpCliInput = wpCli.buildKeyInputs.wpCli;
const apacheDefaultSite = apacheDefaultSiteRemovalBuildStep();
const apacheListen = apacheListenBuildStep(DEBIAN_APACHE_PORTS_CONF_PATH);
const apacheSslPorts = apacheDebianSslBuildStep();
const lineArray = (name, xs) => whatLines(name, xs);
const body = [
  "namespace planner",
  "",
  "// Generated by generate_plan_data.mjs from the reference PHP service modules.",
  "",
  "pub struct PhpVersionInfo {",
  "    pub version: str,",
  "    pub apache_image: str,",
  "    pub fpm_image: str,",
  "    pub cli_image: str,",
  "    pub security_until: str,",
  "}",
  "",
  "pub struct PhpComposerRelease {",
  "    pub version: str,",
  "    pub sha256: str,",
  "    pub url: str,",
  "}",
  "",
  "pub struct PhpPrerequisites {",
  "    pub apt: Vec<str>,",
  "    pub extensions: Vec<str>,",
  "    pub command: str,",
  "}",
  "",
  "pub struct PhpExtensionRelease {",
  "    pub version: str,",
  "    pub url: str,",
  "    pub sha256: str,",
  "    pub php: Vec<str>,",
  "}",
  "",
  "pub struct PhpExtensionRecipe {",
  "    pub name: str,",
  "    pub apt: Vec<str>,",
  "    pub core: Vec<str>,",
  "    pub needs: Vec<str>,",
  "    pub integrates: Vec<(str, str)>,",
  "    pub source_dir: Option<str>,",
  "    pub configures: Vec<(str, Vec<str>)>,",
  "    pub releases: Vec<PhpExtensionRelease>,",
  "}",
  "",
  "pub struct PhpXdebugStep {",
  "    pub command: str,",
  "    pub version: str,",
  "    pub url: str,",
  "    pub sha256: str,",
  "    pub php_version: str,",
  "    pub context_name: str,",
  "    pub tarball_path: str,",
  "}",
  "",
  `pub fn php_versions() -> Vec<PhpVersionInfo> { [${versionRows.join(", ")}] }`,
  "",
  `pub fn php_composer_releases() -> Vec<PhpComposerRelease> { [${composerReleases.join(", ")}] }`,
  "",
  `pub fn php_composer_majors() -> Vec<(str, str)> { [${composerMajorRows.join(", ")}] }`,
  "",
  `pub fn php_composer_default_version() -> str { ${literal(PHP_COMPOSER.version)} }`,
  "",
  `pub fn php_artifact_refresh_after_ms() -> u64 { ${STOCK_TAG_REFRESH_AFTER_MS}u64 }`,
  "",
  `pub fn php_extension_names() -> Vec<str> { ${vector(PHP_EXTENSION_NAMES)} }`,
  "",
  `pub fn php_baseline_ini() -> str { ${raw(renderPhpBaselineIni())} }`,
  "",
  `pub fn php_baseline_command() -> str { ${literal(baseline.command)} }`,
  "",
  `pub fn php_baseline_key_content() -> str { ${raw(baselineKey.content)} }`,
  "",
  `pub fn php_baseline_step_id() -> str { ${literal(PHP_BASELINE_STEP_ID)} }`,
  "",
  `pub fn php_prerequisites_step_id() -> str { ${literal(PHP_PREREQUISITES_STEP_ID)} }`,
  "",
  `pub fn php_composer_step_id() -> str { ${literal(PHP_COMPOSER_STEP_ID)} }`,
  "",
  `pub fn php_extensions_step_id() -> str { ${literal(PHP_EXTENSIONS_STEP_ID)} }`,
  "",
  `pub fn php_composer_packages_step_id() -> str { ${literal(PHP_COMPOSER_PACKAGES_STEP_ID)} }`,
  "",
  `pub fn php_prerequisites(version: str) -> Option<PhpPrerequisites> { match version { ${prereqSteps.join(" ")} _ => .None, } }`,
  "",
  `pub fn php_composer_command(version: str) -> Option<Vec<str>> { match version { ${composerCommands.join(" ")} _ => .None, } }`,
  "",
  `pub fn php_composer_cache_target() -> str { ${literal(PHP_COMPOSER_CACHE_TARGET)} }`,
  "",
  `pub fn php_composer_phar() -> str { ${literal(PHP_COMPOSER_PHAR)} }`,
  "",
  `pub fn php_composer_launcher() -> str { ${literal(PHP_COMPOSER_LAUNCHER)} }`,
  "",
  `pub fn php_composer_cache_store() -> str { ${literal(PHP_COMPOSER_CACHE.store)} }`,
  "",
  `pub fn php_xdebug_step(version: str) -> Option<PhpXdebugStep> { match version { ${SUPPORTED_PHP_VERSIONS.map(xdebugStep).join(" ")} _ => .None, } }`,
  "",
  `pub fn php_xdebug_ini() -> str { ${literal(PHP_XDEBUG_INI)} }`,
  "",
  `pub fn php_xdebug_client_host() -> str { ${literal(PHP_XDEBUG_CLIENT_HOST)} }`,
  "",
  `pub fn php_xdebug_port() -> u64 { ${PHP_XDEBUG_PORT}u64 }`,
  "",
  `pub fn php_xdebug_script(via: str) -> Option<str> { match via { ${xdebugScripts.join(" ")} _ => .None, } }`,
  "",
  `pub fn php_xdebug_config_env() -> str { ${literal(`client_host=${PHP_XDEBUG_CLIENT_HOST} client_port=${String(PHP_XDEBUG_PORT)}`)} }`,
  "",
  `pub fn php_debugger_host_alias() -> str { ${literal(DEBUGGER_HOST_ALIAS)} }`,
  "",
  `pub fn php_host_gateway_target() -> str { ${literal(HOST_GATEWAY_TARGET)} }`,
  "",
  `pub fn php_extension_recipes() -> Vec<PhpExtensionRecipe> { [${extensionRecipes.join("\n")}] }`,
  "",
  `pub fn php_loaded_extensions(version: str) -> Vec<str> { match version { ${loadedByVersion.join(" ")} _ => [], } }`,
  "",
  `pub fn php_installable_extensions(version: str) -> Vec<str> { match version { ${installableByVersion.join(" ")} _ => [], } }`,
  "",
  `pub fn php_wp_cli_step_command() -> str { ${literal(wpCli.command)} }`,
  "",
  `pub fn php_wp_cli_step_id() -> str { ${literal(wpCli.id)} }`,
  "",
  `pub fn php_wp_cli_acquisition_version() -> str { ${literal(wpCliInput.version)} }`,
  "",
  `pub fn php_wp_cli_acquisition_url() -> str { ${literal(wpCliAcquisition.url)} }`,
  "",
  `pub fn php_wp_cli_acquisition_sha256() -> str { ${literal(wpCliInput.sha256)} }`,
  "",
  `pub fn php_wp_cli_acquisition_context() -> str { ${literal(wpCliAcquisition.contextName)} }`,
  "",
  `pub fn php_wp_cli_acquisition_path() -> str { ${literal(wpCliAcquisition.path)} }`,
  "",
  `pub fn php_wp_cli_apache_config_target() -> str { ${literal(PHP_WP_CLI_APACHE_CONFIG.target)} }`,
  "",
  `pub fn php_wp_cli_apache_config_content() -> str { ${raw(PHP_WP_CLI_APACHE_CONFIG.content)} }`,
  "",
  `pub fn php_local_launcher() -> Vec<str> { ${vector([...phpLocalLauncher])} }`,
  "",
  `pub fn php_drupal_local_launcher() -> Vec<str> { ${vector([...drupalLocalLauncher])} }`,
  "",
  `pub fn php_cli_keep_alive() -> Vec<str> { ${vector([...PHP_CLI_KEEP_ALIVE])} }`,
  "",
  `pub fn php_fpm_config_path() -> str { ${literal(PHP_FPM_CONFIG_PATH)} }`,
  "",
  `pub fn php_settings_ini_path() -> str { ${literal(PHP_SETTINGS_INI_PATH)} }`,
  "",
  `pub fn php_config_file_path() -> str { ${literal(PHP_CONFIG_FILE_PATH)} }`,
  "",
  `pub fn php_apache_log_sources() -> Vec<(str, str, str)> { [${PHP_APACHE_LOG_SOURCES.map(
    (source) => `(${literal(source.id)}, ${literal(source.label ?? "")}, ${literal(source.stream)})`,
  ).join(", ")}] }`,
  "",
  `pub fn php_fpm_log_sources() -> Vec<(str, str, str)> { [${PHP_FPM_LOG_SOURCES.map(
    (source) => `(${literal(source.id)}, ${literal(source.label ?? "")}, ${literal(source.stream)})`,
  ).join(", ")}] }`,
  "",
  `${'pub fn php_baseline_ini_path() -> str { '+literal(PHP_BASELINE_INI_PATH)+' }'}`,
  "",
  lineArray("php_windows_bind_worker_lines", windowsBindWorkerIdentity(true)),
  "",
  lineArray("php_windows_bind_worker_lines_default", windowsBindWorkerIdentity(false)),
  "",
  lineArray("apache_plain_listener_directives", plainListenerCanonicalDirectives),
  "",
  lineArray("php_apache_error_page_directives", apacheErrorPageDirectives()),
  "",
  lineArray("apache_hidden_path_directives", apacheHiddenPathDirectives()),
  "",
  lineArray(
    "apache_tls_directives",
    apacheTlsDirectives("{{SERVER_NAME}}"),
  ),
  "",
  `pub fn php_apache_tls_ports() -> (u64, u64) { (${APACHE_TLS_PORT}u64, ${APACHE_TLS_FALLBACK_PORT}u64) }`,
  "",
  ...(() => {
    const rows = Object.entries(PHP_DB_CLIENT_VERSIONS).flatMap(([family, versions]) =>
      versions.map((version) => {
        const [step] = phpDbClientBuildStepsForSources([{ family, version }]);
        return { family, version, command: step.command, source: step.buildKeyInputs.dbClient.source };
      }),
    );
    return [
      `pub fn php_db_client_command(family: str, version: str) -> Option<str> { match (family, version) { ${rows
        .map((row) => `        (${literal(row.family)}, ${literal(row.version)}) => .Some(${literal(row.command)}),`)
        .join("\n")} _ => .None, } }`,
      "",
      `pub fn php_db_client_source(family: str, version: str) -> Option<std.json.Value> { match (family, version) { ${rows
        .map((row) => `        (${literal(row.family)}, ${literal(row.version)}) => .Some(${jsonBlood(row.source)}),`)
        .join("\n")} _ => .None, } }`,
    ];
  })(),
  "",
  `pub fn apache_tls_endpoint_name(service: str) -> str { "${'${service}'}-https" }`,
  "",
  `pub fn apache_tls_port(plain: u64) -> u64 { if plain == ${APACHE_TLS_PORT}u64 { ${APACHE_TLS_FALLBACK_PORT}u64 } else { ${APACHE_TLS_PORT}u64 } }`,
  "",
  `pub fn php_apache_default_site_step_id() -> str { ${literal(apacheDefaultSite.id)} }`,
  "",
  `pub fn php_apache_default_site_command() -> Vec<str> { ${vector([...apacheDefaultSite.command])} }`,
  "",
  `pub fn apache_listen_step_id() -> str { ${literal(APACHE_LISTEN_BUILD_STEP_ID)} }`,
  "",
  `pub fn php_apache_listen_command() -> Vec<str> { ${vector([...apacheListen.command])} }`,
  "",
  ...[["listen", apacheListenBuildStep], ["rewrite", apacheRewriteModuleBuildStep], ["ssl", apacheSslModuleBuildStep]].flatMap(([name, build]) => {
    const step = build(HTTPD_CONF_PATH);
    return [`pub fn httpd_${name}_step() -> (str, Vec<str>) { (${literal(step.id)}, ${vector([...step.command])}) }`, ""];
  }),
  `pub fn caddy_launcher_command() -> Vec<str> { ${vector([...caddyLauncherCommand()])} }`,
  "",
  `pub fn caddyfile_template() -> str { ${raw(renderCaddyfile({ port: 1, docRoot: "/ROOT" }).replace("http://:1 ", "http://:{{PORT}} ").replace('"/ROOT"', "{{ROOT}}"))} }`,
  "",
  `pub fn php_apache_ssl_ports_step_id() -> str { ${literal(APACHE_SSL_PORTS_BUILD_STEP_ID)} }`,
  "",
  `pub fn php_apache_ssl_ports_command() -> Vec<str> { ${vector([...apacheSslPorts.command])} }`,
  "",
  `pub fn php_error_page_files() -> Vec<(str, str)> { [${landoErrorPageFiles()
    .map((file) => `(${literal(file.target)}, ${raw(file.content)})`)
    .join(", ")}] }`,
  "",
  `pub fn php_xdebug_pin_for(version: str) -> Option<PhpXdebugStep> { php_xdebug_step(version) }`,
  "",
  `pub fn php_security_support_until(version: str) -> str { match version { ${SUPPORTED_PHP_VERSIONS.map(
    (v) => `${literal(v)} => ${literal(PHP_SECURITY_SUPPORT_THROUGH[v])},`,
  ).join(" ")} _ => "", } }`,
  "",
].join("\n");
if (process.argv.includes("--write")) {
  writeFileSync(out, body);
  console.log(`wrote ${out}`);
} else {
  const current = readFileSync(out, "utf8");
  if (current !== body) {
    console.error("php_generated.blood is out of date; run bun native/planner/generate_plan_data.mjs --write");
    process.exit(1);
  }
}
