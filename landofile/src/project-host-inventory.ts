import { isAbsolute, normalize } from "node:path";
import { isPathWithin } from "@lando/paths";
import { parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import {
  AppMountInput,
  ComposeBooleanOrStringField,
  type EventStep,
  GpgAgentConfig,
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

const toolingItems = (
  { defaultsValid, tooling }: ReturnType<typeof projectHostCode>,
  report: Report,
  offline?: OfflineAuthorityFacts,
) => {
  if (!defaultsValid) {
    report("unavailable-authority", ["toolingDefaults"], [], "unresolved");
    offline?.opaquePaths.push(["toolingDefaults"]);
  }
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

const eventItems = (
  declared: unknown,
  { events, targets }: ReturnType<typeof projectHostCode>,
  reporting: { readonly report: Report; readonly offline?: OfflineAuthorityFacts | undefined },
) => {
  const { report, offline } = reporting;
  for (const [name, event] of entries(declared))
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

const securityFields = ["cap_add", "cap_drop", "devices", "security_opt", "gpus"] as const;
const decodeSecurityField = securityFields.map(
  (key) => [key, Schema.decodeUnknownResult(ServiceConfig.fields[key])] as const,
);
const decodeDeploy = Schema.decodeUnknownResult(ServiceConfig.fields.deploy);

const serviceItems = (
  document: AuthoredDocument["value"],
  report: Report,
  evidence: ProjectHostEvidence | undefined,
) => {
  const binds = evidence?.binds;
  const canonical = (path: unknown) =>
    typeof path === "string" && isAbsolute(path) && normalize(path) === path;
  const bind = (
    path: ValidationIssuePath,
    related?: readonly ValidationIssuePath[],
    kind: "bind-mount" | "secret-file" = "bind-mount",
  ) => {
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
  // An explicit include beneath a shadow can become a separate host bind.
  const reopens = (mount: Readonly<Record<string, unknown>>, path: ValidationIssuePath) => {
    if (mount.includes !== undefined && !Array.isArray(mount.includes))
      report("bind-mount", [...path, "includes"], [], "unresolved");
    for (const [index, entry] of list(mount.includes).entries()) {
      const candidate = [...path, "includes", index];
      if (typeof entry !== "string" || hasTemplate(entry)) report("bind-mount", candidate, [], "unresolved");
      else bind(candidate);
    }
  };
  for (const [name, value] of entries(document.services)) {
    const path = ["services", name];
    if (!isPlainRecord(value)) {
      report("unavailable-authority", path, [], "unresolved");
      continue;
    }
    const service = value;
    for (const field of ["mounts", "volumes"] as const) {
      if (service[field] !== undefined && !Array.isArray(service[field]))
        report("bind-mount", [...path, field], [], "unresolved");
      for (const [index, entry] of list(service[field]).entries()) {
        const kind = mountKind(entry, field);
        const mountPath = [...path, field, index];
        if (kind === undefined) report("bind-mount", mountPath, [], "unresolved");
        if (kind !== "bind") continue;
        bind(mountPath);
        if (field === "mounts") reopens(record(entry), mountPath);
      }
    }
    if (service.appMount !== undefined) {
      const decoded = decodeAppMount(service.appMount, strict);
      if (Result.isFailure(decoded)) report("bind-mount", [...path, "appMount"], [], "unresolved");
      else reopens(record(decoded.success), [...path, "appMount"]);
    }
    if (service.configs !== undefined && !Array.isArray(service.configs))
      report("bind-mount", [...path, "configs"], [], "unresolved");
    for (const [index, grant] of list(service.configs).entries()) {
      const name = Result.getOrUndefined(decodeConfigGrant([grant], strict))?.[0]?.source;
      const grantPath = [...path, "configs", index];
      const configPath = name === undefined ? undefined : ["configs", name, "file"];
      const definition = name === undefined ? {} : record(valueAtPath(document, ["configs", name]));
      const { content, file, external } = definition;
      if (typeof content === "string" && file === undefined && external !== true) continue;
      if (
        configPath === undefined ||
        external === true ||
        content !== undefined ||
        typeof file !== "string" ||
        file.length === 0 ||
        hasTemplate(file)
      )
        report("bind-mount", grantPath, configPath && [configPath], "unresolved");
      else bind(grantPath, [configPath]);
    }
    const buildSecrets = record(service.build).secrets;
    for (const [grants, grantsPath] of [
      [service.secrets, [...path, "secrets"]],
      [buildSecrets, [...path, "build", "secrets"]],
    ] as const) {
      if (grants !== undefined && !Array.isArray(grants)) report("secret-file", grantsPath, [], "unresolved");
      for (const [index, grant] of list(grants).entries()) {
        const name = Result.getOrUndefined(decodeSecretGrant([grant], strict))?.[0]?.source;
        // A store reference reads no host file.
        if (name !== undefined && (typeof name !== "string" || holdsSecretReference(name))) continue;
        const grantPath = [...grantsPath, index];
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
        else bind(grantPath, [filePath], "secret-file");
      }
    }
    if (service.privileged !== undefined) {
      const privileged = decodePrivileged(service.privileged, strict);
      if (Result.isFailure(privileged))
        report("container-security", [...path, "privileged"], [], "unresolved");
      else if (
        privileged.success === true ||
        (typeof privileged.success === "string" && /^(true|yes|on|1)$/iu.test(privileged.success))
      )
        report("container-security", [...path, "privileged"]);
    }
    for (const [key, decode] of decodeSecurityField) {
      if (service[key] === undefined) continue;
      const decoded = decode(service[key], strict);
      if (Result.isFailure(decoded)) report("container-security", [...path, key], [], "unresolved");
      else if (
        decoded.success !== undefined &&
        (!Array.isArray(decoded.success) || decoded.success.length > 0)
      )
        report("container-security", [...path, key]);
    }
    if (service.deploy !== undefined) {
      const decoded = decodeDeploy(service.deploy, strict);
      const devices = ["resources", "reservations", "devices"] as const;
      if (Result.isFailure(decoded)) report("container-security", [...path, "deploy"], [], "unresolved");
      else if (list(valueAtPath(decoded.success, devices)).length > 0)
        report("container-security", [...path, "deploy", ...devices]);
    }
    for (const role of ["healthcheck", "readiness"] as const) {
      if (service[role] === undefined) continue;
      const probePath = [...path, role];
      const decoded = decodeReadiness(service[role], strict);
      if (Result.isFailure(decoded)) {
        report("readiness-command", probePath, [], "unresolved");
        continue;
      }
      const probe = decoded.success;
      if (probe === undefined) continue;
      const authored = record(service[role]);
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
        continue;
      }
      if (role === "healthcheck") continue;
      if (inactive) {
        // Normalization strips disabled command content. Recover only its location.
        if (commandPath !== undefined) report("readiness-command", commandPath, related, "declared");
        continue;
      }
      if (probe.kind !== "command" || probe.command === undefined || target === "service") continue;
      report("readiness-command", location, related, target === "host" ? "effective" : "unresolved");
    }
  }
};

const exposureItems = (
  document: AuthoredDocument["value"],
  report: Report,
  forwarding: ProjectHostEvidence["agentForwarding"],
) => {
  for (const [field, key, enabled] of [
    ["sshAgent", "mode", "host"],
    ["gpgAgent", "forward", true],
  ] as const) {
    const value = document[field];
    if (value === undefined) continue;
    const decoded = field === "sshAgent" ? decodeSshAgent(value, strict) : decodeGpgAgent(value, strict);
    if (decoded._tag === "Failure") {
      report("agent-forwarding", [field], [], "unresolved");
      continue;
    }
    const config = record(decoded.success);
    const socket = typeof config.socket === "string" ? [field, "socket"] : undefined;
    if (typeof config.socket === "string" && hasTemplate(config.socket)) {
      report("agent-forwarding", [field, "socket"], [], "unresolved");
      continue;
    }
    if (config[key] === enabled || (config[key] === undefined && socket !== undefined)) {
      const selection = field === "sshAgent" ? forwarding?.ssh : forwarding?.gpg;
      const path = config[key] === enabled ? [field, key] : [field, "socket"];
      report(
        "agent-forwarding",
        path,
        config[key] === enabled && socket ? [socket] : [],
        selection === "inactive" ? "declared" : (selection ?? "unresolved"),
      );
    }
  }
};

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
  toolingItems(hostCode, report, offline);
  eventItems(document.value.events, hostCode, { report, offline });
  serviceItems(document.value, report, usable);
  exposureItems(document.value, report, usable?.agentForwarding);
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
