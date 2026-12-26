/**
 * Removed authored spellings from N1/N2/N3a. Nothing decodes these keys; each
 * produces one `key.renamed` finding that names the canonical spelling.
 *
 * Ownership: this table owns every listed spelling, including `dockerfileInline`
 * (not `build.unsupported-key`) and every camelCase Compose twin. The Compose
 * rejection pass never lists these paths, so it cannot double-report them.
 * Native endpoint `appProtocol`, plan `workingDirectory`/`dependsOn`, and
 * `appMount.readOnly` stay valid and are outside this table.
 */
import { Predicate } from "effect";
import { VARIANT_EXCLUDED_FIELDS, landofilePolicyPath } from "../landofile/variant-path.ts";
import { yamlScalarText } from "../yaml/scalar.ts";

/**
 * Path patterns ending in the removed key. `*` matches one segment (service name,
 * list index, or nested map key). First match wins; keep more specific paths first.
 * A variant's `config` is itself a Landofile, so each row also matches there.
 */
const RENAMED_LANDOFILE_KEYS = [
  {
    path: ["services", "*", "primary"],
    canonical: "primary",
    message: 'The service-level "primary" key moved to the top level of the Landofile.',
    suggestion: ([, name]: readonly (string | number)[], value: unknown) =>
      value === false
        ? "Remove this key. Without a top-level primary, Lando uses the only service or falls back to web if present."
        : `Remove this key and set primary: ${yamlScalarText(String(name))} at the top level of the Landofile.`,
  },
  { path: ["services", "*", "workingDirectory"], canonical: "working_dir" },
  { path: ["services", "*", "envFile"], canonical: "env_file" },
  { path: ["services", "*", "dependsOn"], canonical: "depends_on" },
  {
    path: ["services", "*", "depends_on", "[]"],
    canonical: "depends_on",
    isRemovedForm: (value: unknown) => Predicate.isObject(value) && Object.hasOwn(value, "service"),
    message: "depends_on no longer accepts a list of dependency objects.",
    suggestion: "Use a list of service names or a depends_on condition map keyed by service name.",
  },
  { path: ["services", "*", "ports", "*", "hostIp"], canonical: "host_ip" },
  { path: ["services", "*", "ports", "*", "appProtocol"], canonical: "app_protocol" },
  { path: ["services", "*", "volumes", "*", "readOnly"], canonical: "read_only" },
  { path: ["services", "*", "volumes", "*", "createHostPath"], canonical: "bind.create_host_path" },
  { path: ["services", "*", "volumes", "*", "subpath"], canonical: "volume.subpath" },
  {
    path: ["services", "*", "volumes", "*", "bind", "createHostPath"],
    canonical: "create_host_path",
  },
  { path: ["services", "*", "build", "dockerfileInline"], canonical: "dockerfile_inline" },
  { path: ["services", "*", "db_client"], canonical: "dbClient" },
  {
    path: ["services", "*", "config"],
    canonical: "configFiles",
    suggestion: "Rename config to configFiles. To mount a Compose config by name, use configs.",
  },
  {
    path: ["services", "*", "api"],
    canonical: "lando",
    message: '"api" was removed. Lando 4 has one service format.',
    suggestion:
      'Remove api. To limit which Lando versions can run this app, set lando: "^4" at the top level.',
  },
  {
    path: ["runtime"],
    canonical: "lando",
    message: '"runtime" was removed.',
    suggestion: 'Remove runtime. To limit which Lando versions can run this app, set lando: "^4".',
  },
  {
    path: ["version"],
    canonical: "lando",
    message: '"version" was removed. Only a Compose file has one.',
    suggestion: 'Remove version. To limit which Lando versions can run this app, set lando: "^4".',
  },
  { path: ["events", "*", "*", "command"], canonical: "lando" },
  { path: ["services", "*", "scanner", "timeout"], canonical: "timeoutMs" },
  {
    path: ["services", "*", "certs"],
    canonical: "tls.cert",
    suggestion: "Set tls.cert to true, false, or a block with file and key.",
  },
  {
    path: ["services", "*", "security"],
    canonical: "tls.ca",
    message: '"security" was replaced by "tls.ca" and "outboundProxy.inherit".',
    suggestion: "Set tls.ca.certs, tls.ca.inherit, or outboundProxy.inherit instead.",
  },
  { path: ["services", "*", "healthcheck", "startInterval"], canonical: "startIntervalSeconds" },
  { path: ["services", "*", "readiness", "startInterval"], canonical: "startIntervalSeconds" },
  { path: ["env_file"], canonical: "serviceDefaults.env_file" },
  { path: ["commandAliases", "disabled"], canonical: "excludes" },
  {
    path: ["sshAgent", "sidecar"],
    canonical: "mode",
    suggestion: "Replace sidecar: true with mode: managed, or sidecar: false with mode: host.",
  },
  {
    path: ["agentEnv"],
    canonical: "agentEnv",
    isRemovedForm: Predicate.isBoolean,
    message: "agentEnv no longer takes true or false.",
    suggestion: "Set agentEnv.enabled instead.",
  },
  {
    path: ["proxy"],
    canonical: "services.<name>.routes",
    message: 'The top-level "proxy" key moved to each service\'s routes.',
    suggestion: "Move each service's routes to services.<name>.routes.",
  },
  {
    path: ["include"],
    canonical: "includes",
    suggestion: "Add an includes entry with source and kind: compose for each Compose file.",
  },
  {
    path: ["toolingIncludes"],
    canonical: "includes",
    suggestion: "Add an includes entry with source, kind: tooling, and namespace for each tooling fragment.",
  },
] as const satisfies ReadonlyArray<{
  readonly path: ReadonlyArray<string>;
  readonly canonical: string;
  readonly isRemovedForm?: (value: unknown) => boolean;
  readonly message?: string;
  readonly suggestion?: string | ((path: readonly (string | number)[], value: unknown) => string);
}>;

/**
 * Removed config.yml keys, more specific paths first. Lando treats each one like any other unknown key:
 * loading warns and ignores it, and `lando config validate` fails.
 */
const RENAMED_CONFIG_KEYS: readonly {
  readonly path: readonly string[];
  readonly canonical: string;
}[] = [
  { path: ["defaultProviderId"], canonical: "defaultProvider" },
  { path: ["defaultRouterService"], canonical: "defaultRouter" },
  { path: ["proxy", "defaultDomain"], canonical: "router.defaultDomain" },
  { path: ["renderer"], canonical: "defaultRenderer" },
  { path: ["allowLoadOutsideRoot"], canonical: "landofileLoad.allowOutsideRoot" },
  { path: ["network", "ca", "injectIntoServices"], canonical: "serviceDefaults.tls.ca.inherit" },
  { path: ["network", "ca"], canonical: "tls.ca" },
  { path: ["network", "proxy", "injectIntoServices"], canonical: "serviceDefaults.outboundProxy.inherit" },
  { path: ["network", "proxy"], canonical: "outboundProxy" },
  { path: ["network", "redirects"], canonical: "outboundRedirects" },
  { path: ["sshAgent", "sidecar"], canonical: "sshAgent.mode" },
  { path: ["commandAliases", "disabled"], canonical: "commandAliases.excludes" },
  { path: ["appEnv"], canonical: "serviceDefaults.environment" },
  { path: ["appLabels"], canonical: "serviceDefaults.labels" },
  { path: ["scanner", "timeout"], canonical: "scanner.timeoutMs" },
];

const startsWith = (path: readonly PropertyKey[], prefix: readonly PropertyKey[]): boolean =>
  prefix.every((segment, index) => path[index] === segment);

const holds = (value: unknown, path: readonly string[]): boolean => {
  const [key, ...rest] = path;
  return key === undefined || (Predicate.hasProperty(value, key) && holds(value[key], rest));
};

/**
 * What replaced `path`, which config.yml does not have. Decoding stops at a removed parent such as
 * `network`, so for a parent this names what replaced each old key `authored` holds under it.
 */
export const renamedConfigKey = (path: readonly PropertyKey[], authored?: unknown): string | undefined => {
  const row = RENAMED_CONFIG_KEYS.find((candidate) => startsWith(path, candidate.path));
  const rows =
    row !== undefined
      ? [row]
      : RENAMED_CONFIG_KEYS.filter(
          (candidate) =>
            startsWith(candidate.path, path) &&
            (authored === undefined || holds(authored, candidate.path.slice(path.length))),
        );
  return rows.length === 0
    ? undefined
    : rows.map((entry) => `${entry.path.join(".")} is now ${entry.canonical}.`).join(" ");
};

const matchesPath = (actual: ReadonlyArray<string | number>, pattern: ReadonlyArray<string>): boolean =>
  actual.length === pattern.length &&
  pattern.every((segment, index) => {
    if (segment === "*") return true;
    if (segment === "[]") return typeof actual[index] === "number";
    return String(actual[index]) === segment;
  });

/** Attach `key.renamed` reason, message, and suggestion when the leaf path is a removed spelling. */
export const applyRenamedConfigKey = <
  T extends {
    readonly path: ReadonlyArray<string | number | symbol>;
    readonly message: string;
    readonly kind?: string;
    readonly reason?: string;
    readonly suggestion?: string;
  },
>(
  leaf: T,
  authored: unknown,
  document: "landofile" | "config" = "landofile",
): T => {
  if (document === "config") {
    const suggestion = leaf.kind === "unexpected" ? renamedConfigKey(leaf.path, authored) : undefined;
    return suggestion === undefined ? leaf : { ...leaf, reason: "key.renamed", suggestion };
  }
  const segments = leaf.path.map((segment) => (typeof segment === "number" ? segment : String(segment)));
  const path = landofilePolicyPath(segments);
  for (const entry of RENAMED_LANDOFILE_KEYS) {
    if (!matchesPath(path, entry.path)) continue;
    if ("isRemovedForm" in entry && !entry.isRemovedForm(authored)) continue;
    const removed = path.at(-1);
    const advice = "suggestion" in entry ? entry.suggestion : `Rename ${removed} to ${entry.canonical}.`;
    const suggestion = typeof advice === "function" ? advice(path, authored) : advice;
    const rootOnly = path !== segments && VARIANT_EXCLUDED_FIELDS.some((key) => key === entry.canonical);
    return {
      ...leaf,
      reason: "key.renamed",
      message: "message" in entry ? entry.message : `"${removed}" was renamed to "${entry.canonical}".`,
      suggestion: rootOnly
        ? `${suggestion} Put it at the top level with this variant's when, because a variant cannot declare ${entry.canonical}.`
        : suggestion,
    };
  }
  return leaf;
};
