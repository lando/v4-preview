import type { RouterPortHolder, RouterPortsExhausted } from "@lando/sdk/errors";

const assertNever = (value: never): never => {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
};

const MAX_MESSAGE_HOLDERS = 4;

type RootState = "present" | "missing" | "unknown";

const rootNote = (dataRoot: string | undefined, state: RootState | undefined): string =>
  dataRoot === undefined
    ? ""
    : state === undefined
      ? ` (data root ${dataRoot})`
      : ` (data root ${dataRoot}, ${state})`;

const describeHolder = (holder: RouterPortHolder): string => {
  switch (holder.kind) {
    case "lando-container":
      return `Lando container ${holder.containerName}${rootNote(holder.dataRoot, holder.dataRootState)}`;
    case "lando-socket-proxy":
      return `Lando socket proxy (${holder.systemdUnit})${rootNote(holder.dataRoot, holder.dataRootState)}`;
    case "lando-runtime":
      return `Lando runtime process ${holder.process}${holder.pid === undefined ? "" : ` (pid ${String(holder.pid)})`}${rootNote(holder.dataRoot, holder.dataRootState)}`;
    case "process": {
      const who =
        holder.label ?? (holder.process === undefined ? "host process" : `process ${holder.process}`);
      const pid = holder.pid === undefined ? "" : ` (pid ${String(holder.pid)})`;
      const unit = holder.systemdUnit === undefined ? "" : ` (${holder.systemdUnit}.service)`;
      return `${who}${pid}${unit}`;
    }
    default:
      return assertNever(holder);
  }
};

const listOf = (values: ReadonlyArray<string>): string => {
  const unique = [...new Set(values)];
  const shown = unique.slice(0, 4).join(", ");
  return unique.length <= 4 ? shown : `${shown}, and ${String(unique.length - 4)} more`;
};

/** Composes the concise message and actionable remediation for an exhausted router failure. */
export const routerExhaustionCopy = (
  failure: RouterPortsExhausted,
  holders: ReadonlyArray<RouterPortHolder>,
): { readonly message: string; readonly remediation: string } => {
  if (holders.length === 0) return { message: failure.message, remediation: failure.remediation };
  const visible = holders
    .slice(0, MAX_MESSAGE_HOLDERS)
    .map((holder) => `${String(holder.port)} (${holder.scheme}) is held by ${describeHolder(holder)}`);
  const rest = holders.length - visible.length;
  const message = `${failure.message} Identified port holders: ${visible.join("; ")}${rest > 0 ? `; and ${String(rest)} more` : ""}.`;
  const containers = holders.filter(
    (holder): holder is Extract<RouterPortHolder, { readonly kind: "lando-container" }> =>
      holder.kind === "lando-container",
  );
  const helpers = holders.filter(
    (holder): holder is Extract<RouterPortHolder, { readonly kind: "lando-socket-proxy" }> =>
      holder.kind === "lando-socket-proxy",
  );
  const missingContainers = containers.filter((holder) => holder.dataRootState === "missing");
  const unknownContainers = containers.filter((holder) => holder.dataRootState === "unknown");
  const missingHelpers = helpers.filter((holder) => holder.dataRootState === "missing");
  const liveAppContainers = containers.filter(
    (holder) => holder.app !== "global" && holder.dataRootState === "present",
  );
  const liveGlobalHolders = holders.filter(
    (
      holder,
    ): holder is Extract<
      RouterPortHolder,
      { readonly kind: "lando-container" | "lando-socket-proxy" | "lando-runtime" }
    > =>
      holder.kind !== "process" &&
      (holder.kind !== "lando-container" || holder.app === "global") &&
      holder.dataRootState === "present",
  );
  const liveRoots = listOf(
    liveGlobalHolders.flatMap((holder) => (holder.dataRoot === undefined ? [] : [holder.dataRoot])),
  );
  const hasUnknownRuntime = holders.some(
    (holder) =>
      (holder.kind === "lando-runtime" && holder.dataRootState === "unknown") ||
      (holder.kind === "lando-socket-proxy" && holder.dataRootState === undefined),
  );
  const sentences: string[] = [];
  if (missingContainers.length > 0) {
    const names = listOf(
      missingContainers.map(
        (holder) => `${holder.containerName}${holder.dataRoot === undefined ? "" : ` (${holder.dataRoot})`}`,
      ),
    );
    sentences.push(
      `Orphaned Lando container${missingContainers.length === 1 ? "" : "s"} from a missing data root hold ports on the try list (${names}); run \`lando apps:gc\` to list leftovers from deleted data roots, then remove them with \`lando apps:gc --prune --approve <token>\`.`,
    );
  }
  if (liveGlobalHolders.length > 0) {
    sentences.push(
      liveRoots.length > 0
        ? `A live Lando root holds these ports (${liveRoots}); stop its global services (for example, run \`lando global:stop\` with \`LANDO_USER_DATA_ROOT\` set to that root) if you no longer need it.`
        : "A live Lando root holds these ports; stop its global services (for example, run `lando global:stop`) if you no longer need it.",
    );
  }
  if (liveAppContainers.length > 0) {
    const names = listOf(liveAppContainers.map((holder) => holder.containerName));
    const targets = listOf(
      liveAppContainers.map((holder) => {
        const app = holder.app === undefined ? "unknown" : holder.app;
        const service = holder.service === undefined ? "" : `/${holder.service}`;
        const root = holder.dataRoot === undefined ? "" : ` under ${holder.dataRoot}`;
        return `${app}${service}${root}`;
      }),
    );
    sentences.push(
      `A live Lando app container holds ports on the try list (${names}); stop app ${targets} if you no longer need it, or change the router ports.`,
    );
  }
  if (missingHelpers.length > 0) {
    const units = listOf(missingHelpers.map((holder) => holder.systemdUnit));
    sentences.push(
      `A Lando socket proxy left by a removed data root holds ports on the try list (${units}); run \`lando setup\` to replace or remove it.`,
    );
  }
  if (unknownContainers.length > 0) {
    const names = listOf(unknownContainers.map((holder) => holder.containerName));
    sentences.push(
      `Inspect the listed Lando container${unknownContainers.length === 1 ? "" : "s"} on your container runtime (${names}) and stop or remove them if unused.`,
    );
  }
  if (hasUnknownRuntime) {
    sentences.push(
      "Inspect the listed Lando runtime or port helper and stop it if unused, or change the router ports.",
    );
  }
  if (holders.some((holder) => holder.kind === "process")) {
    sentences.push("Stop the conflicting host process or service, or change the router ports.");
  }
  return {
    message,
    remediation:
      sentences.length === 0 ? failure.remediation : `${sentences.join(" ")} ${failure.remediation}`,
  };
};
