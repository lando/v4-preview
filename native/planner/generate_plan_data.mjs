// Generate static planner facts from the reference service modules.
// Run from the repository root: bun native/planner/generate_plan_data.mjs [--write]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { NODE_PACKAGE_CACHE_PRELOAD_SOURCE } from "../../plugins/service-lando/src/services/node-package-cache.ts";
import { packageManagerBuildStep } from "../../plugins/service-lando/src/services/node-package-manager-install.ts";
import { landoErrorPageBytes } from "../../plugins/service-lando/src/services/http-errors.ts";
import { adminerPlugin } from "../../plugins/service-lando/src/services/_adminer-plugin.ts";
import {
  MSMTP_SUPPORTED_FAMILIES,
  msmtpBuildKeyInput,
  msmtpBuildStepCommand,
  msmtpPinFor,
} from "../../plugins/service-lando/src/services/php-msmtp.ts";
import { phpXhprofCollector, phpXhprofIni } from "../../plugins/service-lando/src/services/_xhprof-collector.ts";
import { isScheduleZoneName } from "../../plugins/schedule/src/jobs.ts";
import { phpXhprofTooling } from "../../plugins/service-lando/src/services/php-xhprof.ts";
import { serviceTypes } from "../../plugins/service-lando/src/index.ts";
import { CORE_SERVICE_ENV_KEYS } from "../../sdk/src/schema/generated/core-service-env.ts";
import {
  MARIADB_DEFAULT_VERSION,
  MARIADB_VERSIONS,
} from "../../plugins/service-lando/src/services/mariadb.ts";
import { MYSQL_DEFAULT_VERSION, MYSQL_VERSIONS } from "../../plugins/service-lando/src/services/mysql.ts";
import {
  POSTGRES_CONFIG_TARGET,
  POSTGRES_DEFAULT_VERSION,
  POSTGRES_VERSIONS,
} from "../../plugins/service-lando/src/services/postgres.ts";
import { MONGODB_DEFAULT_VERSION } from "../../plugins/service-lando/src/services/mongodb.ts";
import { REDIS_DEFAULT_VERSION } from "../../plugins/service-lando/src/services/redis.ts";
import {
  databaseVersionFeature,
  postgresVersionFeature,
} from "../../plugins/service-lando/src/services/_data-version.ts";
import { postgresServerSettings } from "../../plugins/service-lando/src/services/_postgres-conf.ts";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "generated.blood");

function raw(text) {
  if (text.includes('"####')) throw new Error("Raw string delimiter collision");
  return `r####"${text}"####`;
}

const DATA_FAMILY_BASES = [
  "mariadb", "mysql", "postgres", "mongodb", "mssql", "redis", "valkey", "memcached",
  "elasticsearch", "opensearch", "solr", "meilisearch", "rabbitmq", "minio", "localstack",
];
const DEFAULT_VERSIONS = {
  mariadb: MARIADB_DEFAULT_VERSION,
  mysql: MYSQL_DEFAULT_VERSION,
  postgres: POSTGRES_DEFAULT_VERSION,
  mongodb: MONGODB_DEFAULT_VERSION,
  redis: REDIS_DEFAULT_VERSION,
};
const UNVERSIONED_DEFAULTS = { memcached: "memcached:1.6" };

const familyTypes = [...serviceTypes.entries()].filter(([id]) => DATA_FAMILY_BASES.includes(id.split(":")[0]));

function vecStr(values) {
  return `[${values.map((value) => raw(value)).join(", ")}]`;
}

function dataTables() {
  const outLines = [];
  outLines.push("pub fn data_type_known(id: str) -> bool {", "    match id {");
  for (const [id] of familyTypes) outLines.push(`        ${raw(id)} => true,`);
  outLines.push("        _ => false,", "    }", "}", "");
  outLines.push("pub fn data_type_versions(id: str) -> Option<Vec<str>> {", "    match id {");
  for (const [id, type] of familyTypes) {
    if (!type.versions) continue;
    outLines.push(`        ${raw(id)} => {`, `            let versions: Vec<str> = ${vecStr(type.versions)};`, "            .Some(versions)", "        },");
  }
  outLines.push("        _ => .None,", "    }", "}");
  outLines.push("", "pub fn data_type_artifact(id: str, version: str) -> Option<str> {", "    match id {");
  for (const [id, type] of familyTypes) {
    const artifacts = type.artifacts ?? {};
    const entries = Object.entries(artifacts).filter(([key]) => key !== "default");
    if (entries.length === 0) continue;
    outLines.push(`        ${raw(id)} => match version {`);
    for (const [version, artifact] of entries) outLines.push(`            ${raw(version)} => .Some(${raw(artifact)}),`);
    outLines.push("            _ => .None,", "        },");
  }
  outLines.push("        _ => .None,", "    }", "}");
  outLines.push("", "pub fn data_type_default_artifact(id: str) -> Option<str> {", "    match id {");
  for (const [id, type] of familyTypes) {
    const artifacts = type.artifacts ?? {};
    let value;
    if (type.versions && type.versions.length > 0) {
      const version = DEFAULT_VERSIONS[id] ?? DEFAULT_VERSIONS[type.id] ?? type.versions[type.versions.length - 1];
      value = artifacts[version];
    } else if (artifacts.default !== undefined) {
      value = artifacts.default;
    } else if (Object.keys(artifacts).length > 0) {
      value = Object.values(artifacts)[0];
    } else {
      value = UNVERSIONED_DEFAULTS[id] ?? UNVERSIONED_DEFAULTS[type.id];
    }
    if (value !== undefined) outLines.push(`        ${raw(id)} => .Some(${raw(value)}),`);
  }
  outLines.push("        _ => .None,", "    }", "}");
  return outLines;
}

// Image facts of every bundled service type: published artifacts, and the accounts inside them.
function catalogTables() {
  const ids = Array.from(serviceTypes.keys()).sort();
  const outLines = [
    "",
    `fn catalog_type_ids() -> Vec<str> { ${vecStr(ids)} }`,
    "",
    "pub fn catalog_type(id: str) -> Option<CatalogType> {",
    "    match id {",
  ];
  for (const [id, type] of serviceTypes) {
    const { artifacts = {}, identity, versions } = type;
    const fields = [];
    if (versions !== undefined) fields.push("versioned: true");
    const images = Object.entries(artifacts).map(([version, image]) => `(${raw(version)}, ${raw(image)})`);
    if (images.length > 0) fields.push(`artifacts: [${images.join(", ")}]`);
    if (identity !== undefined) {
      const homes = Object.entries(identity.homes).map(([user, home]) => `(${raw(user)}, ${raw(home)})`);
      const parts = [`default_user: ${raw(identity.defaultUser)}`, `homes: [${homes.join(", ")}]`];
      if (identity.preparedHomes !== undefined) parts.push(`prepared_homes: ${vecStr(identity.preparedHomes)}`);
      if (identity.projectUser !== undefined) {
        const { name, uid, gid } = identity.projectUser;
        parts.push(`project_user: .Some(plan.ServiceProjectUser { name: ${raw(name)}, uid: ${uid}, gid: ${gid} })`);
      }
      const launcher = identity.projectUserDefault?.launcherImage;
      if (launcher !== undefined) parts.push(`launcher_image: .Some(${raw(launcher)})`);
      fields.push(`identity: .Some(ImageIdentity { ${parts.join(", ")} })`);
    }
    outLines.push(`        ${raw(id)} => .Some(CatalogType { ${fields.join(", ")} }),`);
  }
  outLines.push("        _ => .None,", "    }", "}");
  return outLines;
}

function dataVersionLiteral(contract, upgradeOverride) {
  const opt = (value, fn) => (value === undefined ? ".None" : `.Some(${fn(value)})`);
  const strings = (values) => vecStr(values);
  const command = (value) => {
    const mounts = value.mounts === undefined ? ".None" : `.Some(${strings(value.mounts)})`;
    return `plan.ServiceDataMigrationCommand { command: ${strings(value.command)}, mounts: ${mounts} }`;
  };
  const migration = (value) => {
    const reasons = Object.entries(value.reasons)
      .map(([key, reason]) => `[${raw(key)}, plan.ServiceDataMigrationReasonsValue { message: ${raw(reason.message)}, remediation: ${raw(reason.remediation)} }]`)
      .join(", ");
    const notes = value.notes === undefined ? ".None" : `.Some(${Object.entries(value.notes).map(([key, note]) => `[${raw(key)}, ${raw(note)}]`).join(", ")})`;
    return `plan.ServiceDataMigration { dump: ${command(value.dump)}, load: ${command(value.load)}, image: ${value.image === undefined ? ".None" : `.Some(${raw(value.image)})`}, reasons: collect_map<str, plan.ServiceDataMigrationReasonsValue>([${reasons}]), notes: ${notes === ".None" ? ".None" : `.Some(collect_map<str, str>([${notes.slice(9, -2)}]))`} }`;
  };
  const series = (value) => {
    const records = value.records
      .map((record) =>
        record.format === "innodb-dictionary-header"
          ? `.InnodbDictionaryHeader { value: plan.ServiceDataVersionRecordInnodbDictionaryHeader { path: ${raw(record.path)} } }`
          : `.Pattern { value: plan.ServiceDataVersionRecordPattern { path: ${raw(record.path)}, pattern: ${raw(record.pattern)} } }`,
      )
      .join(", ");
    const upgrade = upgradeOverride ?? (value.upgrade === "in-place"
      ? ".Marker { value: .InPlace }"
      : `.Migration { value: ${migration(value.upgrade)} }`);
    return `plan.ServiceDataVersionSeries { image_version: ${opt(value.imageVersion, (item) => `plan.ServiceDataImageVersion { env: ${raw(item.env)}, pattern: ${raw(item.pattern)} }`)}, image: ${value.image === undefined ? ".None" : `.Some(${raw(value.image)})`}, image_id: ${value.imageId === undefined ? ".None" : `.Some(${raw(value.imageId)})`}, depth: ${value.depth === 2 ? ".V2" : ".V1"}, records: [${records}], upgrade: ${upgrade} }`;
  };
  const refusals = contract.refusals
    .map((refusal) => {
      const direction = { downgrade: ".Downgrade", upgrade: ".Upgrade", incompatible: ".Incompatible", compare: ".Compare" }[refusal.direction];
      const exitCodes = refusal.exitCodes === undefined ? ".None" : `.Some([${refusal.exitCodes.join(", ")}])`;
      return `plan.ServiceDataVersionRefusal { pattern: ${raw(refusal.pattern)}, exit_codes: ${exitCodes}, direction: ${direction}, hint: ${refusal.hint === undefined ? ".None" : `.Some(${raw(refusal.hint)})`} }`;
    })
    .join(", ");
  return `plan.ServiceDataVersion { target: ${raw(contract.target)}, label: ${raw(contract.label)}, series: ${opt(contract.series, series)}, refusals: [${refusals}] }`;
}

function dataVersionFunctions() {
  const outLines = [];
  const mariadb = databaseVersionFeature("mariadb", "x").config.dataVersion;
  const mysql = databaseVersionFeature("mysql", "x").config.dataVersion;
  const mongo = databaseVersionFeature("mongo", "x").config.dataVersion;
  const postgres = postgresVersionFeature("x", postgresServerSettings({ type: "postgres" }, POSTGRES_CONFIG_TARGET)).config.dataVersion;
  outLines.push("", "pub fn mariadb_data_version() -> plan.ServiceDataVersion {", `    ${dataVersionLiteral(mariadb)}`, "}");
  outLines.push("", "pub fn mysql_data_version() -> plan.ServiceDataVersion {", `    ${dataVersionLiteral(mysql)}`, "}");
  outLines.push("", "pub fn mongodb_data_version() -> plan.ServiceDataVersion {", `    ${dataVersionLiteral(mongo)}`, "}");
  const dump = postgres.series.upgrade.dump;
  const load = postgres.series.upgrade.load;
  const reasons = postgres.series.upgrade.reasons;
  const notes = postgres.series.upgrade.notes;
  outLines.push(
    "",
    "pub fn postgres_migration(settings: Vec<str>) -> plan.ServiceDataMigration {",
    "    let dump_command: Vec<str> = [\"bash\", \"-c\", " + raw(dump.command[2]) + ", \"lando-postgres-migration\"]",
    "    let load_command: Vec<str> = [\"bash\", \"-c\", " + raw(load.command[2]) + ", \"lando-postgres-migration\"]",
    "    let file: Option<str> = .None",
    "    for setting in settings.clone() {",
    "        let prefix = \"config_file=\"",
    "        if setting.starts_with(prefix.clone()) {",
    "            file = .Some(setting[prefix.len()..].clone())",
    "        }",
    "        dump_command.push(setting.clone())",
    "        load_command.push(setting.clone())",
    "    }",
    "    let mounts: Option<Vec<str>> = match file { .Some(path) => .Some([path]), .None => .None }",
    "    let reason_values = Map.new<str, plan.ServiceDataMigrationReasonsValue>()",
    ...Object.entries(reasons).map(([key, reason]) => `    reason_values.insert(${raw(key)}, plan.ServiceDataMigrationReasonsValue { message: ${raw(reason.message)}, remediation: ${raw(reason.remediation)} })`),
    "    let note_values = Map.new<str, str>()",
    ...Object.entries(notes).map(([key, note]) => `    note_values.insert(${raw(key)}, ${raw(note)})`),
    "    plan.ServiceDataMigration {",
    "        dump: plan.ServiceDataMigrationCommand { command: dump_command, mounts: mounts.clone() },",
    "        load: plan.ServiceDataMigrationCommand { command: load_command, mounts },",
    `        image: .Some(${raw(postgres.series.upgrade.image)}),`,
    "        reasons: reason_values,",
    "        notes: .Some(note_values),",
    "    }",
    "}",
    "",
    "pub fn postgres_data_version(settings: Vec<str>) -> plan.ServiceDataVersion {",
    "    let postgres_upgrade = plan.ServiceDataUpgrade.Migration { value: postgres_migration(settings) }",
    "    let value = " + dataVersionLiteral(postgres, "postgres_upgrade"),
    "    value",
    "}",
  );
  return outLines;
}

const msmtpRows = MSMTP_SUPPORTED_FAMILIES.map((family) => {
  const pin = msmtpPinFor(family);
  const command = msmtpBuildStepCommand(pin, { host: "{{HOST}}", port: "{{PORT}}" });
  return `        ${JSON.stringify(family)} => .Some((${raw(command)}, ${raw(JSON.stringify(msmtpBuildKeyInput(pin)))})),`;
});
const msmtpFn = `// The build command that installs msmtp, and what identifies the package it installs.
fn msmtp_step(family: str) -> Option<(str, str)> {
    match family {
${msmtpRows.join("\n")}
        _ => .None,
    }
}`;

const xhprofTask = phpXhprofTooling("", "on", { via: "apache", port: 80, webroot: "" }).xhprof;
const xhprofFns = `fn php_xhprof_collector(start: str) -> str {
    if start == "on" { ${raw(phpXhprofCollector("on"))} } else { ${raw(phpXhprofCollector("off"))} }
}

fn php_xhprof_ini() -> str { ${raw(phpXhprofIni)} }

fn php_xhprof_script() -> str { ${raw(xhprofTask.cmd[2])} }

fn php_xhprof_status_script() -> str { ${raw(xhprofTask.cmd[4])} }`;

const zones = [...new Set(["UTC", ...Intl.supportedValuesOf("timeZone")])].filter(isScheduleZoneName).sort();

const lines = [
  "namespace planner",
  "",
  "// Generated by generate_plan_data.mjs from the reference service modules.",
  "",
  `pub fn node_cache_preload() -> str { ${raw(NODE_PACKAGE_CACHE_PRELOAD_SOURCE)} }`,
  "",
  "// Checks an npm package of pnpm or Yarn and writes its launchers.",
  `fn node_manager_publisher() -> str { ${raw(packageManagerBuildStep({ name: "pnpm", version: "9.1.0" }).command[2])} }`,
  "",
  `pub fn adminer_plugin() -> str { ${raw(adminerPlugin)} }`,
  "",
  msmtpFn,
  "",
  xhprofFns,
  "",
  "// Every name has a space on both sides.",
  `fn time_zones() -> str { ${raw(` ${zones.join(" ")} `)} }`,
  "",
  "pub fn error_page(status: str) -> str {",
  "    match status {",
  `        "403" => ${raw(landoErrorPageBytes(403))},`,
  `        "404" => ${raw(landoErrorPageBytes(404))},`,
  '        _ => "",',
  "    }",
  "}",
  "",
  "pub fn core_service_env_keys() -> Vec<str> {",
  `    let keys: Vec<str> = ${vecStr(CORE_SERVICE_ENV_KEYS)}`,
  "    keys",
  "}",
  "",
  ...dataTables(),
  ...catalogTables(),
  ...dataVersionFunctions(),
  "",
];
const content = lines.join("\n");
if (process.argv.includes("--write")) {
  writeFileSync(out, content);
  console.log(`wrote ${out}`);
  await Bun.spawnSync(["bun", join(here, "generate_php_data.mjs"), "--write"], { stdout: "inherit" });
  await Bun.spawnSync(["bun", join(here, "generate_lang_data.mjs"), "--write"], { stdout: "inherit" });
} else {
  const current = readFileSync(out, "utf8");
  if (current !== content) {
    console.error("generated.blood is out of date; run bun native/planner/generate_plan_data.mjs --write");
    process.exit(1);
  }
  const php = Bun.spawnSync(["bun", join(here, "generate_php_data.mjs")], { stdout: "inherit", stderr: "inherit" });
  if (php.exitCode !== 0) process.exit(php.exitCode ?? 1);
  const lang = Bun.spawnSync(["bun", join(here, "generate_lang_data.mjs")], { stdout: "inherit", stderr: "inherit" });
  if (lang.exitCode !== 0) process.exit(lang.exitCode ?? 1);
}
