import { isAbsolute, normalize } from "node:path";
import { isPathWithin } from "@lando/paths";
import { parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import {
  AppMountInput,
  ComposeBooleanOrStringField,
  type ComposeLogging,
  type EventStep,
  GpgAgentConfig,
  type LandofileShape,
  MountInput,
  ServiceConfig,
  ServiceName,
  SshAgentConfig,
  type ValidationIssuePath,
  type ValidationIssueSource,
  authoredProbeTargetError,
  parseShortVolume,
} from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue } from "effect";
import {
  type OutsideFiles,
  eventStepHostReach,
  isInactiveEventStep,
  projectHostCode,
  toolingHostSites,
} from "./host-code.ts";
import type { PresentLandofileLayer } from "./layers.ts";
import type { AuthoredDocument, AuthoredOrigin } from "./provenance.ts";
import { inspectToolingTask } from "./tooling-normalize.ts";
import { valueAtPath } from "./validation-suggestions.ts";

type Location = { readonly path: ValidationIssuePath; readonly source: ValidationIssueSource };

export type ProjectHostItem = Location & {
  readonly kind:
    | "tooling-command"
    | "tooling-var"
    | "event-command"
    | "readiness-command"
    | "script"
    | "typescript"
    | "bind-mount"
    | "secret-file"
    | "env-file"
    | "build-context"
    | "container-security"
    | "agent-forwarding"
    | "agent-sandbox"
    | "unavailable-authority";
  readonly status: "declared" | "effective" | "unresolved";
  readonly related?: readonly Location[];
};

export const projectHostScript = (file: string) =>
  ({
    kind: "script",
    status: "effective",
    path: [],
    source: { file, layer: "script", path: [] },
  }) as const satisfies ProjectHostItem;

type BindObservation =
  | { readonly selection: "inactive" }
  | { readonly selection: "effective"; readonly canonicalSource: string };

interface ProjectHostEvidence {
  /** Opaque identity of the inspected immutable snapshot, including resolved inputs. */
  readonly identity: string;
  readonly acquisition: "complete" | "incomplete";
  readonly validation: "complete" | "incomplete";
  readonly binds?: {
    readonly canonicalAppRoot: string;
    /** Keyed by the JSON array of the inventory location, after runtime selection. */
    readonly observations: ReadonlyMap<string, BindObservation>;
  };
  /** Inherited target for an authored readiness command with no explicit target. */
  readonly readinessTargets?: ReadonlyMap<string, "host" | "service">;
  /** Project host forwarding selection after inherited modes and eligible recipients are considered. */
  readonly agentForwarding?: {
    readonly ssh?: "effective" | "inactive";
    readonly gpg?: "effective" | "inactive";
  };
  /** Effective posture confirmed for each named declaration, with inherited settings accounted for. */
  readonly sandboxes?: ReadonlyMap<string, "effective" | "inactive">;
}

export interface ProjectHostInventoryInput {
  readonly identity: string;
  /** Winning project declarations and origins before installation or runtime contributions. Shadowed
   * declarations are outside this view, so it cannot prove absence across all authored sources. */
  readonly document: AuthoredDocument;
  readonly layers: readonly PresentLandofileLayer[];
  readonly scripts: readonly { readonly path: string }[];
  /** Files that event steps name and that are not provably inside the project. */
  readonly outsideFiles: OutsideFiles;
  /** Acquisition, validation, or materialization gaps that can hide project authority. */
  readonly unavailable: readonly (Location & { readonly source: AuthoredOrigin })[];
  readonly evidence?: ProjectHostEvidence | undefined;
}

export interface ProjectHostInventory {
  readonly identity: string;
  readonly completeness: "complete" | "incomplete";
  readonly gaps: readonly ("snapshot-evidence" | "acquisition" | "validation" | "unresolved-authority")[];
  readonly items: readonly ProjectHostItem[];
}

const entries = (value: unknown) => (isPlainRecord(value) ? Object.entries(value) : []);
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Readonly<Record<string, unknown>> => (isPlainRecord(value) ? value : {});
const strict = { onExcessProperty: "error" } as const;
/** Text with a `${secret:...}` reference, or an expression that is one: a secret read from a store. */
const holdsSecretReference = (value: string) =>
  Result.match(parseLandofileValueEither(value, { filePath: "" }), {
    onFailure: () => false,
    onSuccess: ({ whole, segments }) =>
      segments.some(
        (segment) =>
          segment.kind === "SecretRefSegment" ||
          (whole &&
            segment.kind === "InterpolationSegment" &&
            segment.expression.kind === "Path" &&
            segment.expression.head === "secrets"),
      ),
  });
const hasTemplate = (value: string | undefined) => value?.includes("{{") === true;

const composeVolume = Schema.decodeUnknownResult(ServiceConfig.fields.volumes);
const decodeReadiness = Schema.decodeUnknownResult(ServiceConfig.fields.readiness);
const decodeConfigGrant = Schema.decodeUnknownResult(ServiceConfig.fields.configs);
const decodeSecretGrant = Schema.decodeUnknownResult(ServiceConfig.fields.secrets);
const decodeAppMount = Schema.decodeUnknownResult(AppMountInput);
const decodeMount = Schema.decodeUnknownResult(MountInput);
const decodePrivileged = Schema.decodeUnknownResult(ComposeBooleanOrStringField);
const decodeSshAgent = Schema.decodeUnknownResult(SshAgentConfig);
const decodeGpgAgent = Schema.decodeUnknownResult(GpgAgentConfig);

const mountKind = (entry: unknown, field: "mounts" | "volumes") => {
  if (field === "volumes") {
    const volume = Result.getOrUndefined(composeVolume([entry], strict))?.[0];
    return hasTemplate(typeof entry === "string" ? entry : volume?.source) ? undefined : volume?.type;
  }
  const mount = Result.getOrUndefined(decodeMount(entry, strict));
  if (mount === undefined) return undefined;
  if (typeof mount !== "string") {
    if (mount.type === "inline") return mount.type;
    if (hasTemplate(mount.source) || ((mount.type === undefined || mount.type === "bind") && !mount.source))
      return undefined;
    return mount.type ?? "bind";
  }
  if (hasTemplate(mount)) return undefined;
  try {
    return parseShortVolume(mount).type;
  } catch (cause) {
    if (cause instanceof SchemaIssue.InvalidValue) return undefined;
    throw cause;
  }
};

type Report = (
  kind: ProjectHostItem["kind"],
  path: ValidationIssuePath,
  related?: readonly ValidationIssuePath[],
  status?: ProjectHostItem["status"],
) => void;

interface OfflineAuthorityFacts {
  readonly opaquePaths: ValidationIssuePath[];
  readonly unconfirmedGrants: ValidationIssuePath[];
}

/** What the reviews of the keys of a Landofile share. */
interface DocumentReview {
  readonly document: AuthoredDocument["value"];
  readonly hostCode: ReturnType<typeof projectHostCode>;
  readonly evidence: ProjectHostEvidence | undefined;
  readonly report: Report;
  readonly offline: OfflineAuthorityFacts | undefined;
}

const reviewToolingDefaults = ({ hostCode, report, offline }: DocumentReview) => {
  if (hostCode.defaultsValid) return;
  report("unavailable-authority", ["toolingDefaults"], [], "unresolved");
  offline?.opaquePaths.push(["toolingDefaults"]);
};

const reviewTooling = ({ hostCode: { tooling }, report, offline }: DocumentReview) => {
  for (const { name, entry, own, task } of tooling) {
    const path = ["tooling", name];
    if (own === undefined || task === undefined) {
      report("unavailable-authority", path, [], "unresolved");
      offline?.opaquePaths.push(path);
      continue;
    }
    const sites = toolingHostSites(task);
    const dynamic = sites.some(({ reach }) => reach === "unresolved");
    const invalid =
      (!dynamic || offline !== undefined) &&
      task.disabled !== true &&
      Result.isFailure(inspectToolingTask(name, task));
    if (dynamic || invalid) {
      report("unavailable-authority", path, [], "unresolved");
      if (invalid) offline?.opaquePaths.push(path);
      continue;
    }
    const inherited = own.service === undefined ? ["toolingDefaults", "service"] : [...path, "service"];
    for (const { kind, command, selector } of sites)
      report(
        kind,
        typeof entry === "string" && kind === "tooling-command" ? path : [...path, ...command],
        [selector === undefined ? inherited : [...path, ...selector]],
        task.disabled ? "declared" : "effective",
      );
  }
};

/** Where an event step says what it runs, and the authored location that decides it runs on the host. */
const eventStepSites = (
  step: Exclude<EventStep, string>,
  tasks: Readonly<Record<string, unknown>>,
): { readonly field: string; readonly related: readonly ValidationIssuePath[] } => {
  const task = (name: string) => (Object.hasOwn(tasks, name) ? [["tooling", name]] : []);
  if ("task" in step && step.task !== undefined) return { field: "task", related: task(step.task) };
  if ("lando" in step && step.lando !== undefined)
    return { field: "lando", related: task(step.lando.replace(/^app:/u, "")) };
  return { field: "cmd" in step && step.cmd !== undefined ? "cmd" : "defer", related: [] };
};

const reviewEvents = ({ document, hostCode: { events, targets }, report, offline }: DocumentReview) => {
  for (const [name, event] of entries(document.events))
    if (!Array.isArray(event)) {
      report("unavailable-authority", ["events", name], [], "unresolved");
      offline?.opaquePaths.push(["events", name]);
    }
  for (const { event, index, step } of events) {
    const path = ["events", event, index];
    if (step === undefined) {
      report("unavailable-authority", path, [], "unresolved");
      offline?.opaquePaths.push(path);
      offline?.unconfirmedGrants.push(path);
      continue;
    }
    if (typeof step === "string") continue;
    const reach = eventStepHostReach(step, targets);
    if (reach === undefined) continue;
    const { field, related } = eventStepSites(step, targets.tasks);
    const direct = field === "cmd" || field === "defer";
    if (reach === "unresolved") {
      report("unavailable-authority", [...path, direct ? "service" : field], [], "unresolved");
      continue;
    }
    report(
      "event-command",
      [...path, field],
      direct ? [[...path, "service"]] : related,
      isInactiveEventStep(step) ? "declared" : "effective",
    );
  }
};

const decodeCapAdd = Schema.decodeUnknownResult(ServiceConfig.fields.cap_add);
const decodeDevices = Schema.decodeUnknownResult(ServiceConfig.fields.devices);
const decodeSecurityOpt = Schema.decodeUnknownResult(ServiceConfig.fields.security_opt);
const decodeGpus = Schema.decodeUnknownResult(ServiceConfig.fields.gpus);
const decodeLogging = Schema.decodeUnknownResult(ServiceConfig.fields.logging);
const decodeDeploy = Schema.decodeUnknownResult(ServiceConfig.fields.deploy);
const decodeEnvFile = Schema.decodeUnknownResult(ServiceConfig.fields.env_file);

const nonEmptyList = (value: unknown) => !Array.isArray(value) || value.length > 0;

/** What both Docker and Podman give a container that asks for nothing. */
const DEFAULT_CAPABILITIES: ReadonlySet<string> = new Set([
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "NET_BIND_SERVICE",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_CHROOT",
]);

/** What `ALL` stands for beside those, as of Linux 5.9. */
const OTHER_CAPABILITIES = [
  "AUDIT_CONTROL",
  "AUDIT_READ",
  "AUDIT_WRITE",
  "BLOCK_SUSPEND",
  "BPF",
  "CHECKPOINT_RESTORE",
  "DAC_READ_SEARCH",
  "IPC_LOCK",
  "IPC_OWNER",
  "LEASE",
  "LINUX_IMMUTABLE",
  "MAC_ADMIN",
  "MAC_OVERRIDE",
  "MKNOD",
  "NET_ADMIN",
  "NET_BROADCAST",
  "NET_RAW",
  "PERFMON",
  "SYS_ADMIN",
  "SYS_BOOT",
  "SYS_MODULE",
  "SYS_NICE",
  "SYS_PACCT",
  "SYS_PTRACE",
  "SYS_RAWIO",
  "SYS_RESOURCE",
  "SYS_TIME",
  "SYS_TTY_CONFIG",
  "SYSLOG",
  "WAKE_ALARM",
] as const;

/** The capabilities in a list, however the project spells them. */
const capabilityNames = (value: unknown): readonly string[] => [
  ...new Set(list(value).map((name) => String(name).toUpperCase().replace(/^CAP_/u, ""))),
];

/** The capabilities in a list that a container doesn't have without asking. */
const extraCapabilities = (value: unknown): readonly string[] =>
  capabilityNames(value).filter((name) => !DEFAULT_CAPABILITIES.has(name));

/** `extraCapabilities` of `added`, with each one that `ALL` still gives after `dropped`. */
export const grantedCapabilities = (added: unknown, dropped: unknown): readonly string[] => {
  const names = extraCapabilities(added);
  if (!names.includes("ALL")) return names;
  const without = new Set(capabilityNames(dropped));
  return [...new Set([...names, ...OTHER_CAPABILITIES.filter((name) => !without.has(name))])];
};

const NO_NEW_PRIVILEGES = /^no-new-privileges(?:[:=]true)?$/u;

/** Whether an entry does anything but keep the service's processes from gaining privileges. */
export const mayLoosen = (option: unknown) => typeof option !== "string" || !NO_NEW_PRIVILEGES.test(option);

/** Drivers that keep the output where Lando's own logs are read from, or drop it. */
const LOCAL_LOG_DRIVERS: ReadonlySet<string> = new Set([
  "json-file",
  "k8s-file",
  "local",
  "journald",
  "none",
]);
/** An engine can ignore the case of a name, so any other spelling is one nobody has judged. */
const LOCAL_LOG_OPTIONS: ReadonlySet<string> = new Set([
  "max-size",
  "max-file",
  "max-buffer-size",
  "compress",
  "mode",
  "tag",
  "labels",
  "labels-regex",
  "env",
  "env-regex",
]);

/** Whether the engine may write or send the output of a service somewhere of the project's choosing. */
const logsLeave = ({ driver, options = {} }: ComposeLogging) =>
  (driver !== undefined && !LOCAL_LOG_DRIVERS.has(driver)) ||
  Object.keys(options).some((option) => !LOCAL_LOG_OPTIONS.has(option));

/** One key of one service, with what the reviews of its keys share. */
interface ServiceSetting {
  readonly document: AuthoredDocument["value"];
  readonly name: string;
  /** Where the key is. */
  readonly path: ValidationIssuePath;
  readonly value: unknown;
  readonly evidence: ProjectHostEvidence | undefined;
  readonly report: Report;
  readonly file: HostFileReport;
}

type HostFileReport = (
  path: ValidationIssuePath,
  related?: readonly ValidationIssuePath[],
  kind?: HostFileKind,
) => void;
type HostFileKind = "bind-mount" | "secret-file" | "env-file" | "build-context";

const hostFileReport = (report: Report, evidence: ProjectHostEvidence | undefined): HostFileReport => {
  const binds = evidence?.binds;
  const canonical = (path: unknown) =>
    typeof path === "string" && isAbsolute(path) && normalize(path) === path;
  return (path, related, kind = "bind-mount") => {
    const observation = binds?.observations.get(JSON.stringify(path));
    if (observation?.selection === "inactive") report(kind, path, related, "declared");
    else if (
      observation === undefined ||
      binds === undefined ||
      !canonical(binds.canonicalAppRoot) ||
      !canonical(observation.canonicalSource)
    )
      report(kind, path, related, "unresolved");
    else if (!isPathWithin(binds.canonicalAppRoot, observation.canonicalSource)) report(kind, path, related);
  };
};

/** An explicit include beneath a shadow can become a separate host bind. */
const reviewReopened = (
  mount: Readonly<Record<string, unknown>>,
  path: ValidationIssuePath,
  { report, file }: Pick<ServiceSetting, "report" | "file">,
) => {
  if (mount.includes !== undefined && !Array.isArray(mount.includes))
    report("bind-mount", [...path, "includes"], [], "unresolved");
  for (const [index, entry] of list(mount.includes).entries()) {
    const candidate = [...path, "includes", index];
    if (typeof entry !== "string" || hasTemplate(entry)) report("bind-mount", candidate, [], "unresolved");
    else file(candidate);
  }
};

const reviewMounts = (field: "mounts" | "volumes") => (setting: ServiceSetting) => {
  const { path, value, report, file } = setting;
  if (!Array.isArray(value)) report("bind-mount", path, [], "unresolved");
  for (const [index, entry] of list(value).entries()) {
    const kind = mountKind(entry, field);
    const mountPath = [...path, index];
    if (kind === undefined) report("bind-mount", mountPath, [], "unresolved");
    if (kind !== "bind") continue;
    file(mountPath);
    if (field === "mounts") reviewReopened(record(entry), mountPath, setting);
  }
};

const reviewAppMount = (setting: ServiceSetting) => {
  const decoded = decodeAppMount(setting.value, strict);
  if (Result.isFailure(decoded)) setting.report("bind-mount", setting.path, [], "unresolved");
  else reviewReopened(record(decoded.success), setting.path, setting);
};

const reviewConfigs = ({ document, path, value, report, file }: ServiceSetting) => {
  if (!Array.isArray(value)) report("bind-mount", path, [], "unresolved");
  for (const [index, grant] of list(value).entries()) {
    const name = Result.getOrUndefined(decodeConfigGrant([grant], strict))?.[0]?.source;
    const grantPath = [...path, index];
    const configPath = name === undefined ? undefined : ["configs", name, "file"];
    const definition = name === undefined ? {} : record(valueAtPath(document, ["configs", name]));
    const { content, file: source, external } = definition;
    if (typeof content === "string" && source === undefined && external !== true) continue;
    if (
      configPath === undefined ||
      external === true ||
      content !== undefined ||
      typeof source !== "string" ||
      source.length === 0 ||
      hasTemplate(source)
    )
      report("bind-mount", grantPath, configPath && [configPath], "unresolved");
    else file(grantPath, [configPath]);
  }
};

const reviewSecrets = ({ document, path, value, report, file }: ServiceSetting) => {
  if (!Array.isArray(value)) report("secret-file", path, [], "unresolved");
  for (const [index, grant] of list(value).entries()) {
    const name = Result.getOrUndefined(decodeSecretGrant([grant], strict))?.[0]?.source;
    // A store reference reads no host file.
    if (name !== undefined && (typeof name !== "string" || holdsSecretReference(name))) continue;
    const grantPath = [...path, index];
    if (name === undefined) {
      report("secret-file", grantPath, [], "unresolved");
      continue;
    }
    const secret = record(valueAtPath(document, ["secrets", name]));
    // Content and environment sources read no host file.
    if (secret.file === undefined && (secret.content !== undefined || secret.environment !== undefined))
      continue;
    const filePath = ["secrets", name, "file"];
    if (typeof secret.file !== "string" || secret.file.length === 0 || hasTemplate(secret.file))
      report("secret-file", grantPath, [filePath], "unresolved");
    else file(grantPath, [filePath], "secret-file");
  }
};

const reviewBuild = (setting: ServiceSetting) => {
  const { path, value, report, file } = setting;
  const build = record(value);
  if (build.secrets !== undefined)
    reviewSecrets({ ...setting, path: [...path, "secrets"], value: build.secrets });
  // Without a context of its own, an image is built from the project's folder.
  const [context, contextPath] =
    typeof value === "string" ? [value, path] : [build.context, [...path, "context"]];
  if (context === undefined) return;
  if (typeof context !== "string" || hasTemplate(context))
    report("build-context", contextPath, [], "unresolved");
  else file(contextPath, [], "build-context");
};

const reviewEnvFile = ({
  path,
  value,
  report,
  file,
}: Pick<ServiceSetting, "path" | "value" | "report" | "file">) => {
  const decoded = Result.getOrUndefined(decodeEnvFile(value, strict));
  if (decoded === undefined) report("env-file", path, [], "unresolved");
  for (const [index, source] of (decoded ?? []).entries()) {
    const sourcePath = typeof value === "string" ? path : [...path, index];
    if (hasTemplate(source)) report("env-file", sourcePath, [], "unresolved");
    else file(sourcePath, [], "env-file");
  }
};

/** Reports a key whose value loosens the container, or that nobody can read, with the key that limits it. */
const reviewSecurity =
  <A>(
    decode: (value: unknown, options: typeof strict) => Result.Result<A, unknown>,
    loosens: (value: A) => boolean,
    limit: (value: A) => keyof ServiceConfig | undefined = () => undefined,
  ) =>
  ({ document, name, path, value, report }: ServiceSetting) => {
    const decoded = decode(value, strict);
    if (Result.isFailure(decoded)) {
      report("container-security", path, [], "unresolved");
      return;
    }
    if (decoded.success === undefined || !loosens(decoded.success)) return;
    const limitedBy = limit(decoded.success);
    const limitPath = limitedBy === undefined ? undefined : ["services", name, limitedBy];
    const limited = limitPath !== undefined && valueAtPath(document, limitPath) !== undefined;
    report("container-security", path, limited ? [limitPath] : []);
  };

const RESERVED_DEVICES = ["resources", "reservations", "devices"] as const;

const reviewDeploy = ({ path, value, report }: ServiceSetting) => {
  const decoded = decodeDeploy(value, strict);
  if (Result.isFailure(decoded)) report("container-security", path, [], "unresolved");
  else if (list(valueAtPath(decoded.success, RESERVED_DEVICES)).length > 0)
    report("container-security", [...path, ...RESERVED_DEVICES]);
};

const reviewProbe = (role: "healthcheck" | "readiness") => (setting: ServiceSetting) => {
  const { name, path: probePath, value, evidence, report } = setting;
  const decoded = decodeReadiness(value, strict);
  if (Result.isFailure(decoded)) {
    report("readiness-command", probePath, [], "unresolved");
    return;
  }
  const probe = decoded.success;
  if (probe === undefined) return;
  const authored = record(value);
  const commandPath =
    authored.command !== undefined
      ? [...probePath, "command"]
      : authored.test !== undefined && list(authored.test)[0] !== "NONE"
        ? [...probePath, "test"]
        : undefined;
  const related = authored.target === undefined ? [] : [[...probePath, "target"]];
  const location = commandPath ?? probePath;
  const inactive = probe === false || probe.kind === "none";
  const target =
    probe === false
      ? undefined
      : (probe.target ??
        (role === "readiness" && !inactive ? evidence?.readinessTargets?.get(name) : undefined));
  const selected = probe === false || target === undefined ? probe : { ...probe, target };
  if (authoredProbeTargetError(selected, ServiceName.make(name), role) !== undefined) {
    if (role === "readiness") report("readiness-command", location, related, "unresolved");
    else report("readiness-command", probePath, [], "unresolved");
    return;
  }
  if (role === "healthcheck") return;
  if (inactive) {
    // Normalization strips disabled command content. Recover only its location.
    if (commandPath !== undefined) report("readiness-command", commandPath, related, "declared");
    return;
  }
  if (probe.kind !== "command" || probe.command === undefined || target === "service") return;
  report("readiness-command", location, related, target === "host" ? "effective" : "unresolved");
};

/** Which review a setting needs, or why it needs none: it gives nothing of the host to a container. */
type Reviewed<T, Review> = Record<Exclude<keyof T, `x-${string}`>, Review | "contained">;

/**
 * How each key of a service is reviewed, in the order people are asked. A key that the schema gains
 * fails to compile until someone decides whether it needs an approval.
 */
const serviceReviews = {
  mounts: reviewMounts("mounts"),
  volumes: reviewMounts("volumes"),
  appMount: reviewAppMount,
  configs: reviewConfigs,
  secrets: reviewSecrets,
  build: reviewBuild,
  env_file: reviewEnvFile,
  privileged: reviewSecurity(
    decodePrivileged,
    (value) => value === true || (typeof value === "string" && /^(true|yes|on|1)$/iu.test(value)),
  ),
  cap_add: reviewSecurity(
    decodeCapAdd,
    (names) => extraCapabilities(names).length > 0,
    // Without `ALL`, what `cap_drop` takes away is only what a container has without asking.
    (names) => (extraCapabilities(names).includes("ALL") ? "cap_drop" : undefined),
  ),
  devices: reviewSecurity(decodeDevices, nonEmptyList),
  security_opt: reviewSecurity(decodeSecurityOpt, (options) => options?.some(mayLoosen) === true),
  gpus: reviewSecurity(decodeGpus, nonEmptyList),
  deploy: reviewDeploy,
  logging: reviewSecurity(decodeLogging, (logging) => logging !== undefined && logsLeave(logging)),
  healthcheck: reviewProbe("healthcheck"),
  readiness: reviewProbe("readiness"),
  // The engine refuses a kernel setting that reaches past the container's own namespaces.
  sysctls: "contained",
  // Groups only open mounts and devices, and an approval of those already covers full use of them.
  group_add: "contained",
  // Only takes powers away. An approval of `cap_add: [ALL]` covers what it leaves.
  cap_drop: "contained",
  // These open a service to others, not this computer to the service.
  networks: "contained",
  ports: "contained",
  endpoints: "contained",
  // Reads only files that planning keeps inside the project.
  configFiles: "contained",
  dotenv: "contained",
  packageRoot: "contained",
  tls: "contained",
  type: "contained",
  image: "contained",
  command: "contained",
  extraArgs: "contained",
  entrypoint: "contained",
  user: "contained",
  projectUser: "contained",
  working_dir: "contained",
  bucket: "contained",
  sqlite: "contained",
  persist: "contained",
  creds: "contained",
  hosts: "contained",
  mailFrom: "contained",
  cores: "contained",
  port: "contained",
  consolePort: "contained",
  framework: "contained",
  packageCache: "contained",
  webroot: "contained",
  backend: "contained",
  uploadDirs: "contained",
  allowOverride: "contained",
  composer: "contained",
  globals: "contained",
  via: "contained",
  xdebug: "contained",
  ini: "contained",
  cnf: "contained",
  conf: "contained",
  extensions: "contained",
  xhprof: "contained",
  schedule: "contained",
  dbClient: "contained",
  environment: "contained",
  labels: "contained",
  restart: "contained",
  ulimits: "contained",
  shm_size: "contained",
  dns: "contained",
  dns_search: "contained",
  dns_opt: "contained",
  extra_hosts: "contained",
  stop_signal: "contained",
  stop_grace_period: "contained",
  read_only: "contained",
  platform: "contained",
  init: "contained",
  pull_policy: "contained",
  expose: "contained",
  tmpfs: "contained",
  profiles: "contained",
  storage: "contained",
  home: "contained",
  scanner: "contained",
  routes: "contained",
  logs: "contained",
  hostnames: "contained",
  outboundProxy: "contained",
  depends_on: "contained",
  // Planning refuses `compose` here, the only entry whose settings reach a container.
  providers: "contained",
  from: "contained",
} as const satisfies Reviewed<ServiceConfig, (setting: ServiceSetting) => void>;

const reviewServices = ({ document, report, evidence }: DocumentReview) => {
  const file = hostFileReport(report, evidence);
  for (const [name, service] of entries(document.services)) {
    const path = ["services", name];
    if (!isPlainRecord(service)) {
      report("unavailable-authority", path, [], "unresolved");
      continue;
    }
    for (const [key, review] of Object.entries(serviceReviews)) {
      const value = service[key];
      if (review === "contained" || value === undefined) continue;
      review({ document, name, path: [...path, key], value, evidence, report, file });
    }
  }
};

/** As `serviceReviews`, for the keys of `serviceDefaults`. */
const serviceDefaultReviews = {
  env_file: reviewEnvFile,
  tls: "contained",
  outboundProxy: "contained",
} as const satisfies Reviewed<
  NonNullable<LandofileShape["serviceDefaults"]>,
  (setting: Pick<ServiceSetting, "path" | "value" | "report" | "file">) => void
>;

const reviewServiceDefaults = ({ document, report, evidence }: DocumentReview) => {
  const defaults = record(document.serviceDefaults);
  const file = hostFileReport(report, evidence);
  for (const [key, review] of Object.entries(serviceDefaultReviews)) {
    const value = defaults[key];
    if (review === "contained" || value === undefined) continue;
    review({ path: ["serviceDefaults", key], value, report, file });
  }
};

const reviewAgent =
  (
    agent: "ssh" | "gpg",
    decode: (value: unknown, options: typeof strict) => Result.Result<unknown, unknown>,
    { key, enabled }: { readonly key: string; readonly enabled: unknown },
  ) =>
  ({ document, report, evidence }: DocumentReview) => {
    const field = `${agent}Agent`;
    const decoded = decode(document[field], strict);
    if (Result.isFailure(decoded)) {
      report("agent-forwarding", [field], [], "unresolved");
      return;
    }
    const config = record(decoded.success);
    const socket = typeof config.socket === "string" ? [field, "socket"] : undefined;
    if (typeof config.socket === "string" && hasTemplate(config.socket)) {
      report("agent-forwarding", [field, "socket"], [], "unresolved");
      return;
    }
    const enables = config[key] === enabled;
    if (!enables && (config[key] !== undefined || socket === undefined)) return;
    const selection = evidence?.agentForwarding?.[agent];
    report(
      "agent-forwarding",
      enables ? [field, key] : [field, "socket"],
      enables && socket ? [socket] : [],
      selection === "inactive" ? "declared" : (selection ?? "unresolved"),
    );
  };

/** As `serviceReviews`, for the keys of a Landofile. */
const landofileReviews = {
  toolingDefaults: reviewToolingDefaults,
  tooling: reviewTooling,
  events: reviewEvents,
  services: reviewServices,
  serviceDefaults: reviewServiceDefaults,
  sshAgent: reviewAgent("ssh", decodeSshAgent, { key: "mode", enabled: "host" }),
  gpgAgent: reviewAgent("gpg", decodeGpgAgent, { key: "forward", enabled: true }),
  // Read where a service is given one.
  configs: "contained",
  secrets: "contained",
  // Acquisition reviews what a file is, and the credentials that reading it takes, before its settings.
  includes: "contained",
  name: "contained",
  recipe: "contained",
  lando: "contained",
  provider: "contained",
  toolingEngine: "contained",
  commandAliases: "contained",
  agentEnv: "contained",
  remotes: "contained",
  sync: "contained",
  volumes: "contained",
  networks: "contained",
  primary: "contained",
  pages: "contained",
  router: "contained",
  providers: "contained",
} as const satisfies Reviewed<LandofileShape, (review: DocumentReview) => void>;

/** Classify supplied facts only. Paths and provenance are reported without authored payloads. */
const collectProjectHostAccess = (
  input: ProjectHostInventoryInput,
  offline?: OfflineAuthorityFacts,
): ProjectHostInventory => {
  const { document, identity } = input;
  const evidence = identity !== "" && identity === input.evidence?.identity ? input.evidence : undefined;
  const gaps: ProjectHostInventory["gaps"][number][] = [];
  if (evidence === undefined) gaps.push("snapshot-evidence");
  else {
    if (evidence.acquisition !== "complete") gaps.push("acquisition");
    if (evidence.validation !== "complete") gaps.push("validation");
  }
  const items: ProjectHostItem[] = [];
  const authoredLocation = (
    path: ValidationIssuePath,
    { file, layer, path: original }: AuthoredOrigin,
  ): Location => ({
    path,
    source: { file, layer, path: original },
  });
  const location = (path: ValidationIssuePath): Location =>
    authoredLocation(path, valueOriginAt(document.provenance.origins, path).source);
  const usable = gaps.length === 0 && input.unavailable.length === 0 ? evidence : undefined;
  const report: Report = (kind, path, related = [], status = "effective") => {
    items.push({
      kind,
      status: status === "effective" && usable === undefined ? "unresolved" : status,
      ...location(path),
      ...(related.length > 0 ? { related: related.map(location) } : {}),
    });
  };
  for (const field of ["tooling", "events", "services", "router", "agent"] as const) {
    if (document.value[field] !== undefined && !isPlainRecord(document.value[field])) {
      report("unavailable-authority", [field], [], "unresolved");
      if (field === "tooling" || field === "events") offline?.opaquePaths.push([field]);
    }
  }
  const hostCode = projectHostCode(
    document.value,
    input.scripts.map(({ path }) => path),
    input.outsideFiles,
    offline === undefined
      ? undefined
      : {
          onUndecodableTask: (name, reachesHost) => {
            if (!reachesHost) offline.unconfirmedGrants.push(["tooling", name]);
          },
        },
  );
  for (const [key, review] of Object.entries(landofileReviews))
    if (review !== "contained" && document.value[key] !== undefined)
      review({ document: document.value, hostCode, evidence: usable, report, offline });
  const agent = record(document.value.agent);
  const sandboxes = agent.sandboxes;
  if (sandboxes !== undefined && !isPlainRecord(sandboxes))
    report("unavailable-authority", ["agent", "sandboxes"], [], "unresolved");
  for (const [name, sandbox] of entries(sandboxes)) {
    const path = ["agent", "sandboxes", name];
    const origins = valueOriginAt(document.provenance.origins, path);
    const related: ValidationIssuePath[] = [];
    const visit = (node: typeof origins, current: ValidationIssuePath) => {
      if (node.deleted) return;
      if (node.children.size === 0 && current.length > path.length) related.push(current);
      for (const [key, child] of node.children) visit(child, [...current, key]);
    };
    visit(origins, path);
    if (record(sandbox).provider === undefined && typeof agent.defaultProvider === "string")
      related.push(["agent", "defaultProvider"]);
    const selection = isPlainRecord(sandbox) ? usable?.sandboxes?.get(name) : undefined;
    report(
      "agent-sandbox",
      path,
      related,
      selection === "inactive" ? "declared" : (selection ?? "unresolved"),
    );
  }
  for (const layer of input.layers) {
    if (layer.filePath.endsWith(".ts"))
      items.push({
        kind: "typescript",
        status: "effective",
        path: [],
        source: { file: layer.filePath, layer: layer.layer, path: [] },
      });
  }
  for (const { path } of input.scripts) items.push(projectHostScript(path));
  for (const { path, source } of input.unavailable)
    items.push({ ...authoredLocation(path, source), kind: "unavailable-authority", status: "unresolved" });
  if (items.some(({ status }) => status === "unresolved")) gaps.push("unresolved-authority");
  return { identity, completeness: gaps.length === 0 ? "complete" : "incomplete", gaps, items };
};

export const inventoryProjectHostAccess = (input: ProjectHostInventoryInput) =>
  collectProjectHostAccess(input);

/** Keep comparison facts separate from the inventory's serialized shape. */
export const inspectOfflineProjectHostAccess = (input: ProjectHostInventoryInput) => {
  const facts: OfflineAuthorityFacts = { opaquePaths: [], unconfirmedGrants: [] };
  return { items: collectProjectHostAccess(input, facts).items, ...facts };
};
