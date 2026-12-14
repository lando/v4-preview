import { isIP } from "node:net";
import { isAbsolute, normalize } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import {
  AppMountInput,
  ComposeBooleanOrStringField,
  EventStep,
  GpgAgentConfig,
  MountInput,
  ServiceConfig,
  ServiceName,
  SshAgentConfig,
  ToolingDefaultsShape,
  ToolingTaskInput,
  type ValidationIssuePath,
  type ValidationIssueSource,
  authoredProbeTargetError,
  parseShortVolume,
} from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue } from "effect";
import type { PresentLandofileLayer } from "./layers.ts";
import type { AuthoredDocument, AuthoredOrigin } from "./provenance.ts";
import { applyToolingDefaults } from "./tooling-defaults.ts";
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
    | "container-security"
    | "agent-forwarding"
    | "router-bind"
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
const hasTemplate = (value: string | undefined) => value?.includes("{{") === true;

const composeVolume = Schema.decodeUnknownResult(ServiceConfig.fields.volumes);
const decodeReadiness = Schema.decodeUnknownResult(ServiceConfig.fields.readiness);
const decodeConfigGrant = Schema.decodeUnknownResult(ServiceConfig.fields.configs);
const decodeAppMount = Schema.decodeUnknownResult(AppMountInput);
const decodeMount = Schema.decodeUnknownResult(MountInput);
const decodeTask = Schema.decodeUnknownResult(ToolingTaskInput);
const decodeDefaults = Schema.decodeUnknownResult(ToolingDefaultsShape);
const decodeEvent = Schema.decodeUnknownResult(EventStep);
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

const isLoopback = (address: string): boolean => {
  const host = address
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1");
  if (host === "localhost") return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  if (isIP(host) !== 6 || host.includes("%")) return false;
  const normalized = new URL(`http://[${host}]`).hostname;
  return normalized === "[::1]" || /^\[::ffff:7f[\da-f]{2}:/u.test(normalized);
};

type Report = (
  kind: ProjectHostItem["kind"],
  path: ValidationIssuePath,
  related?: readonly ValidationIssuePath[],
  status?: ProjectHostItem["status"],
) => void;

const toolingItems = (document: AuthoredDocument["value"], report: Report) => {
  const defaults = decodeDefaults(
    document.toolingDefaults === undefined ? {} : document.toolingDefaults,
    strict,
  );
  if (Result.isFailure(defaults)) report("unavailable-authority", ["toolingDefaults"], [], "unresolved");
  for (const [name, entry] of entries(document.tooling)) {
    const path = ["tooling", name];
    const decoded = decodeTask(entry, strict);
    if (Result.isFailure(decoded) || Result.isFailure(defaults)) {
      report("unavailable-authority", path, [], "unresolved");
      continue;
    }
    const own = decoded.success;
    const task = applyToolingDefaults({ [name]: own }, defaults.success)?.[name] ?? own;
    const selectors = [
      task.service,
      ...(task.cmds ?? []).flatMap((step) => (typeof step === "object" ? [step.service] : [])),
      ...Object.values(task.vars ?? {}).flatMap((variable) =>
        typeof variable === "object" ? [variable.service] : [],
      ),
    ];
    if (selectors.some((selector) => hasTemplate(selector))) {
      report("unavailable-authority", path, [], "unresolved");
      continue;
    }
    if (task.disabled !== true && Result.isFailure(inspectToolingTask(name, task))) {
      report("unavailable-authority", path, [], "unresolved");
      continue;
    }
    const targetPath = own.service === undefined ? ["toolingDefaults", "service"] : [...path, "service"];
    const status = task.disabled ? "declared" : "effective";
    if (task.cmd !== undefined && task.service === ":host")
      report("tooling-command", typeof entry === "string" ? path : [...path, "cmd"], [targetPath], status);
    for (const [index, step] of (task.cmds ?? []).entries()) {
      const inline = typeof step === "object";
      const service = inline ? step.service : undefined;
      if ((service ?? task.service) !== ":host") continue;
      const stepPath = [...path, "cmds", index];
      report(
        "tooling-command",
        inline ? [...stepPath, "cmd"] : stepPath,
        [service === undefined ? targetPath : [...stepPath, "service"]],
        status,
      );
    }
    for (const [name, variable] of Object.entries(task.vars ?? {})) {
      if (typeof variable !== "object" || (variable.service ?? task.service) !== ":host") continue;
      const varPath = [...path, "vars", name];
      report(
        "tooling-var",
        [...varPath, "sh"],
        [variable.service === undefined ? targetPath : [...varPath, "service"]],
        status,
      );
    }
  }
};

const eventItems = (events: unknown, report: Report) => {
  for (const [name, event] of entries(events)) {
    const path = ["events", name];
    if (!Array.isArray(event)) report("unavailable-authority", path, [], "unresolved");
    for (const [index, entry] of list(event).entries()) {
      const stepPath = [...path, index];
      const decoded = decodeEvent(entry, strict);
      if (Result.isFailure(decoded)) {
        report("unavailable-authority", stepPath, [], "unresolved");
        continue;
      }
      const step = record(decoded.success);
      if (typeof step.service === "string" && hasTemplate(step.service)) {
        report("unavailable-authority", [...stepPath, "service"], [], "unresolved");
        continue;
      }
      if (step.service !== ":host") continue;
      const command = typeof step.cmd === "string" ? "cmd" : "defer";
      const emptyLoop = Array.isArray(step.for)
        ? step.for.length === 0
        : Object.values(record(record(step.for).matrix)).some(
            (axis) => Array.isArray(axis) && axis.length === 0,
          );
      if (typeof step[command] === "string")
        report(
          "event-command",
          [...stepPath, command],
          [[...stepPath, "service"]],
          step.if === false || emptyLoop ? "declared" : "effective",
        );
    }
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
  const bind = (path: ValidationIssuePath, related?: readonly ValidationIssuePath[]) => {
    const observation = binds?.observations.get(JSON.stringify(path));
    if (observation?.selection === "inactive") report("bind-mount", path, related, "declared");
    else if (
      observation === undefined ||
      binds === undefined ||
      !canonical(binds.canonicalAppRoot) ||
      !canonical(observation.canonicalSource)
    )
      report("bind-mount", path, related, "unresolved");
    else if (!isPathWithin(binds.canonicalAppRoot, observation.canonicalSource))
      report("bind-mount", path, related);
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
      if (
        configPath === undefined ||
        definition.external === true ||
        typeof definition.file !== "string" ||
        definition.file.length === 0 ||
        hasTemplate(definition.file)
      )
        report("bind-mount", grantPath, configPath && [configPath], "unresolved");
      else bind(grantPath, [configPath]);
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
    ["sshAgent", "sidecar", false],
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
  const address = record(document.router).bindAddress;
  if (address !== undefined && (typeof address !== "string" || hasTemplate(address)))
    report("router-bind", ["router", "bindAddress"], [], "unresolved");
  else if (typeof address === "string" && address.trim() !== "" && !isLoopback(address))
    report("router-bind", ["router", "bindAddress"], [], "declared");
};

/** Classify supplied facts only. Paths and provenance are reported without authored payloads. */
export const inventoryProjectHostAccess = (input: ProjectHostInventoryInput): ProjectHostInventory => {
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
    if (document.value[field] !== undefined && !isPlainRecord(document.value[field]))
      report("unavailable-authority", [field], [], "unresolved");
  }
  toolingItems(document.value, report);
  eventItems(document.value.events, report);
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
