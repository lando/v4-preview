import { FIXED_PORT, typeId } from "./catalog.ts";
import { serviceCursor } from "./claims.ts";
import type { Lando3Path, Lando3ServiceFacts } from "./contract.ts";
import { normalizeAssignments } from "./environment.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { needsReviewServiceKey, rewrittenServiceKey, unsupportedServiceKey } from "./service-diagnostics.ts";

export const numericPort = (value: unknown): number | undefined => {
  const port = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
};

export type ListenPortResolution = {
  readonly variable: string;
  readonly relative: Lando3Path;
  readonly raw: string;
} & (
  | { readonly kind: "literal"; readonly port: number }
  | { readonly kind: "dynamic" | "malformed" }
  /** Nothing reached the value, while Lando 3 sent traffic to `keeps`. Only a port to write is `port`. */
  | { readonly kind: "unused"; readonly keeps: number; readonly port: number | undefined }
  | { readonly kind: "conflict"; readonly port: number; readonly authoredPort: unknown }
);

/** The container ports of Compose `ports` entries, or of `moreHttpPorts` ones, as first and last. */
const targetRanges = (entries: unknown): readonly (readonly [number, number])[] =>
  Array.isArray(entries)
    ? entries.flatMap((entry: unknown) => {
        const target = hasPlainObjectPrototype(entry) ? entry.target : entry;
        const [first, last = first] = (String(target).split("/")[0]?.split(":").at(-1) ?? "")
          .split("-")
          .map(Number);
        return first === undefined || last === undefined ? [] : [[first, last] as const];
      })
    : [];
export const targetsPort = (entries: unknown, port: number): boolean =>
  targetRanges(entries).some(([first, last]) => first <= port && port <= last);

/** Where Lando 3 sent a route, or reached an app server, that named no port. */
export const LANDO3_DEFAULT_PORT = 80;
/**
 * Where Lando 3 reached a service that names no port, for the types it sent to one by default. Routes and
 * `portforward` went to port 80 unless a route named another. A published port only repeats what the author
 * opened, a debugger's for example, so alone it counts when it is one a server uses by default.
 */
export const lando3ReachedPort = (
  service: V4Wire,
  {
    routed,
    catalogPort,
    isUsedByOthers = false,
    established,
  }: {
    readonly routed: ReadonlySet<number | undefined>;
    readonly catalogPort?: number | undefined;
    readonly isUsedByOthers?: boolean;
    readonly established?: V4Wire | undefined;
  },
): { readonly port: number; readonly isUsed: boolean } => {
  const isForwarded = service.portforward !== undefined && service.portforward !== false;
  const named = new Set([...routed, ...(isForwarded ? [undefined] : [])]);
  const [only] = named;
  if (named.size === 1 && only !== undefined) return { port: only, isUsed: true };
  const publishes = (port: number) =>
    [mapping(service.overrides).ports, established?.ports].some((ports) => targetsPort(ports, port));
  if (
    named.size > 0 ||
    publishes(LANDO3_DEFAULT_PORT) ||
    catalogPort === undefined ||
    !publishes(catalogPort)
  )
    return {
      port: LANDO3_DEFAULT_PORT,
      isUsed: named.size > 0 || isUsedByOthers || publishes(LANDO3_DEFAULT_PORT),
    };
  return { port: catalogPort, isUsed: true };
};

const escaped = (name: string): string => name.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&");

/** Whether another service names this one, or a URL to it that says no port but 80. */
export const isUsedByOthers = (name: string, services: V4Wire): boolean => {
  const url = new RegExp(`//${escaped(name)}(?::80)?(?![\\w.:-])`, "u");
  const names = (value: unknown): boolean =>
    typeof value === "string"
      ? value === name || url.test(value)
      : Array.isArray(value)
        ? value.some(names)
        : Object.entries(mapping(value)).some(([key, child]) => key === name || names(child));
  return Object.entries(services).some(
    ([other, service]) =>
      // A mail server only hears from the services it lists.
      other !== name &&
      names({
        ...mapping(service),
        type: undefined,
        hogfrom: undefined,
        mailFrom: undefined,
        sendFrom: undefined,
      }),
  );
};

const KEPT_PORT = "Set port ";
export const isPortNote = ({ kind, message }: { readonly kind: string; readonly message: string }): boolean =>
  kind === "generated" && message.startsWith(KEPT_PORT);

/** What the note about a port the files left out says. */
export const keptPort = (service: string, port: number, variable = "PORT") => ({
  message:
    port === LANDO3_DEFAULT_PORT
      ? `${KEPT_PORT}${port} on ${service}, which Lando 3 used when a file named none.`
      : `${KEPT_PORT}${port} on ${service}, the only port its routes name.`,
  remediation: `Lando 4 also passes the port to the app as ${variable}. If the app listens elsewhere, change services.${service}.port.`,
});

/**
 * Where Lando 3 reached an app that sets `PORT` itself. It ignored `PORT` and used the service's port, or 80, so
 * adopting another value would move an app that never listened there. A route or published port at the value
 * shows that the app does, and for a service that only idles, the value is the only evidence.
 */
const reachedElsewhere = (
  service: Readonly<Record<string, unknown>>,
  value: number,
  input: {
    readonly ctx: ServiceLoweringContext;
    readonly lando3Port: number;
    readonly catalogPort: number | undefined;
    readonly isUsed: boolean;
  },
): { readonly keeps: number; readonly port: number | undefined } | undefined => {
  const { ctx, lando3Port, catalogPort } = input;
  const authored = numericPort(service.port);
  const established = ctx.inheritedFromRecipe === true ? undefined : ctx.inherited;
  const keeps =
    authored ??
    (established === undefined ? lando3Port : (numericPort(established.port) ?? catalogPort ?? lando3Port));
  const published = hasPlainObjectPrototype(service.overrides) ? service.overrides.ports : undefined;
  const reaches = (port: number) =>
    ctx.routedPorts?.has(port) === true ||
    targetsPort(published, port) ||
    targetsPort(service.ports, port) ||
    targetsPort(established?.ports, port);
  if (value === keeps || reaches(value) || targetsPort(service.moreHttpPorts, value)) return undefined;
  const isReached =
    authored !== undefined ||
    ctx.inheritedFromRecipe === true ||
    (established === undefined && input.isUsed) ||
    ctx.routedPorts?.has(undefined) === true ||
    (service.portforward !== undefined && service.portforward !== false) ||
    reaches(keeps);
  // An established file already holds the port, or leaves it to the service type.
  return isReached ? { keeps, port: authored ?? (established === undefined ? keeps : undefined) } : undefined;
};

/** Resolve the same winning assignment that environment normalization will retain. */
export const resolveListenPort = (
  service: Readonly<Record<string, unknown>>,
  entry: Lando3ServiceFacts | undefined,
  {
    ctx,
    reached,
  }: {
    readonly ctx: ServiceLoweringContext;
    readonly reached: ReturnType<typeof lando3ReachedPort> | undefined;
  },
): ListenPortResolution | undefined => {
  const variable = entry?.listener?.variable;
  if (variable === undefined) return undefined;
  const overrides = hasPlainObjectPrototype(service.overrides) ? service.overrides : {};
  for (const [environment, base] of [
    [overrides.environment, ["overrides", "environment"]],
    [service.environment, ["environment"]],
  ] as const) {
    const assignment = normalizeAssignments(
      environment,
      { ctx, relative: base },
      "environment",
    ).assignments.find((item) => item.name === variable);
    if (assignment === undefined) continue;
    const raw = assignment.value ?? "an unresolved assignment";
    const authored = { variable, relative: assignment.cell, raw };
    if (raw.includes("$") || raw.includes("{{")) return { ...authored, kind: "dynamic" };
    const port = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return { ...authored, kind: "malformed" };
    }
    const elsewhere =
      reached === undefined
        ? undefined
        : reachedElsewhere(service, port, {
            ctx,
            lando3Port: reached.port,
            catalogPort: entry?.listener?.port,
            isUsed: reached.isUsed,
          });
    if (elsewhere !== undefined) return { ...authored, kind: "unused", ...elsewhere };
    if (service.port !== undefined && Number(service.port) !== port) {
      return { ...authored, kind: "conflict", port, authoredPort: service.port };
    }
    return { ...authored, kind: "literal", port };
  }
  return undefined;
};

export const lowerPortforward = (
  service: Record<string, unknown>,
  listener: { readonly authored: ListenPortResolution | undefined; readonly catalogPort: number | undefined },
  ctx: ServiceLoweringContext,
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const relative = ["portforward"];
  const requested = cursor.take(relative);
  if (requested === undefined || requested === false) return { patch: {}, diagnostics: [] };
  const published =
    (FIXED_PORT.has(typeId(service.type ?? ctx.inherited?.type)) ? undefined : numericPort(service.port)) ??
    (listener.authored?.kind === "literal" || listener.authored?.kind === "unused"
      ? listener.authored.port
      : undefined) ??
    (ctx.inherited?.port === undefined ? listener.catalogPort : numericPort(ctx.inherited.port));
  const hostPort = numericPort(requested);
  if (published === undefined || (requested !== true && hostPort === undefined)) {
    return {
      patch: {},
      diagnostics: [
        cursor.dropTree(
          relative,
          published === undefined
            ? "Port forwarding has no catalog container port to publish."
            : "Port forwarding requires true or a numeric host port.",
          "Configure the equivalent behavior by hand in the generated service if needed.",
        ),
      ],
    };
  }
  return {
    patch: { ports: [requested === true ? String(published) : `${hostPort}:${published}`] },
    diagnostics: [
      rewrittenServiceKey({
        ctx,
        relative,
        message: "Rewrote portforward as a ports publication.",
        remediation: "Review the generated service fields before starting the app.",
      }),
    ],
  };
};

/** Apply after merging: a deletion patch would resurrect the variable in the deep merge. */
export const lowerListenPort = (
  lowered: LoweringPatch,
  resolution: ListenPortResolution | undefined,
  ctx: ServiceLoweringContext,
): LoweringPatch => {
  if (lowered.blocked === true || resolution === undefined) return lowered;
  const { variable, relative, raw } = resolution;
  let message: string;
  let remediation = `Set port: to the TCP port the server should listen on and remove ${variable}.`;
  switch (resolution.kind) {
    case "literal":
    case "unused": {
      const port = resolution.port;
      const { environment, ...patch } = lowered.patch;
      const kept = hasPlainObjectPrototype(environment)
        ? Object.fromEntries(Object.entries(environment).filter(([key]) => key !== variable))
        : {};
      return {
        ...lowered,
        patch: {
          ...patch,
          ...(port === undefined ? {} : { port: patch.port ?? port }),
          ...(Object.keys(kept).length === 0 ? {} : { environment: kept }),
        },
        diagnostics: [
          ...lowered.diagnostics,
          needsReviewServiceKey({
            ctx,
            relative,
            ...(resolution.kind === "unused"
              ? {
                  message: `Removed ${variable} ${raw}. ${port === undefined ? "Lando 3 ignored it, and this service already listens" : "Lando 3 ignored it and reached this service"} on port ${resolution.keeps}. Lando 4 sets ${variable} from port:.`,
                  remediation: `If the app listens on ${raw}, set services.${ctx.serviceName}.port to ${raw}.`,
                }
              : {
                  message: `Moved ${variable} to port: ${port}; Lando 4 sets ${variable} from port:.`,
                  remediation: `Lando 3 itself never read ${variable}; if it only pointed clients in this container at another server, remove port: and configure that connection instead.`,
                }),
          }),
        ],
      };
    }
    case "dynamic":
      message = `Conversion cannot resolve ${variable} (${raw}) to a port; set port: explicitly.`;
      break;
    case "malformed":
      message = `${variable} is ${raw}, not a TCP port number; Lando 4 sets ${variable} from port:.`;
      break;
    case "conflict":
      message = `${variable} is ${resolution.port}, but port: is ${resolution.authoredPort}; Lando 4 sets ${variable} from port:.`;
      remediation = `Keep one value: set port: to the port the server should listen on and remove ${variable}.`;
      break;
    default:
      return resolution satisfies never;
  }
  return {
    ...lowered,
    diagnostics: [...lowered.diagnostics, unsupportedServiceKey({ ctx, relative, message, remediation })],
  };
};
