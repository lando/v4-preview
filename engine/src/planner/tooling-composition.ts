import type { LandofileProvenance } from "@lando/landofile/provenance";
import { applyToolingDefaults } from "@lando/landofile/tooling-defaults";
import { type LandofileShape, ServiceName, type ToolingTaskShape } from "@lando/sdk/schema";
import type { ServiceLaunchers } from "@lando/sdk/services";

export type EffectiveTooling = Readonly<Record<string, ToolingTaskShape>>;

export const enabledToolingEntries = (tooling: EffectiveTooling) =>
  Object.entries(tooling).filter(([, task]) => task.disabled !== true);

export interface ToolingServiceContribution {
  readonly name: string;
  readonly serviceTypeId?: string;
  readonly tooling?: EffectiveTooling;
  readonly launchers?: ServiceLaunchers;
  readonly connectionClientNames?: readonly string[];
}

export interface ToolingComposition {
  readonly landofile: Pick<LandofileShape, "tooling" | "toolingDefaults" | "services">;
  readonly provenance?: LandofileProvenance | undefined;
  readonly primary?: string | undefined;
  readonly services: readonly ToolingServiceContribution[];
}

const compareOrdinal = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const toolingContributors = ({ services, primary }: Pick<ToolingComposition, "services" | "primary">) => {
  const winners = new Map<string, ToolingServiceContribution>();
  const nodeClaims = new Map<string, string[]>();
  const isNode = (service: ToolingServiceContribution) =>
    service.serviceTypeId === "node" || service.serviceTypeId?.startsWith("node:");
  for (const service of services) {
    if (isNode(service)) {
      for (const name of Object.keys(service.tooling ?? {})) {
        const claims = nodeClaims.get(name) ?? [];
        claims.push(service.name);
        nodeClaims.set(name, claims);
      }
    }
  }
  const ordered = [...services].sort(
    (left, right) =>
      Number(right.name === primary) - Number(left.name === primary) || compareOrdinal(left.name, right.name),
  );
  for (const service of ordered) {
    for (const name of Object.keys(service.tooling ?? {}).sort(compareOrdinal)) {
      if (isNode(service) && nodeClaims.get(name)?.length !== 1) continue;
      if (!winners.has(name)) winners.set(name, service);
    }
  }
  return { winners, nodeClaims };
};

export const composeTooling = (input: ToolingComposition) => {
  const { winners, nodeClaims } = toolingContributors(input);
  const contributed: Record<string, ToolingTaskShape> = {};
  for (const [name, service] of winners) {
    const task = service.tooling?.[name];
    if (task !== undefined) contributed[name] = { service: service.name, ...task };
  }
  const beforeDefaults = { ...contributed, ...input.landofile.tooling };
  const tasks: EffectiveTooling = Object.fromEntries(
    Object.entries(applyToolingDefaults(beforeDefaults, input.landofile.toolingDefaults) ?? {}).sort(
      ([left], [right]) => compareOrdinal(left, right),
    ),
  );
  // An authored task (even a disabled one) or a non-Node winner owns the name.
  const collisions = Object.fromEntries(
    [...nodeClaims]
      .filter(([name, services]) => services.length > 1 && !Object.hasOwn(tasks, name))
      .map(([name, services]) => [name, services.sort(compareOrdinal)] as const),
  );
  return { tasks, beforeDefaults, collisions, contributors: winners };
};

export const compileEffectiveTooling = (input: ToolingComposition): EffectiveTooling =>
  composeTooling(input).tasks;

export const connectionClientOwners = (
  input: ToolingComposition,
  contributors = toolingContributors(input).winners,
): Readonly<Record<string, ServiceName>> =>
  Object.fromEntries(
    [...contributors].flatMap(([name, service]) =>
      !Object.hasOwn(input.landofile.tooling ?? {}, name) && service.connectionClientNames?.includes(name)
        ? [[name, ServiceName.make(service.name)]]
        : [],
    ),
  );
