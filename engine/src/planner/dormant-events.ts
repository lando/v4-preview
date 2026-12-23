import type { LandofileShape, ParsedPendingSite, ValidationIssuePath } from "@lando/sdk/schema";
import { RESERVED_EVENT_NAMES } from "./event-names.ts";
import type { EffectiveTooling } from "./tooling-composition.ts";

export const dormantEventCandidates = (
  events: LandofileShape["events"],
  skippedTooling: readonly string[] | undefined,
): ReadonlyMap<string, string> | undefined => {
  if (events === undefined || !skippedTooling?.length) return undefined;
  const candidates = new Map<string, string>();
  for (const task of skippedTooling) {
    for (const event of [`pre-${task}`, `post-${task}`])
      if (Object.hasOwn(events, event) && !RESERVED_EVENT_NAMES.has(event)) candidates.set(event, task);
  }
  return candidates.size === 0 ? undefined : candidates;
};

export const dormantEventNames = (candidates: ReadonlyMap<string, string>, tooling: EffectiveTooling) =>
  new Set([...candidates].filter(([, task]) => !Object.hasOwn(tooling, task)).map(([event]) => event));

export const isEventSite = (
  { path: [section, name] }: { readonly path: ValidationIssuePath },
  names: { readonly has: (key: string) => boolean },
): boolean => section === "events" && typeof name === "string" && names.has(name);

export const withoutDormantEvents = <
  T extends { readonly document: LandofileShape; readonly pendingSites: readonly ParsedPendingSite[] },
>(
  input: T,
  names: ReadonlySet<string>,
): T =>
  names.size === 0
    ? input
    : {
        ...input,
        document: {
          ...input.document,
          events: Object.fromEntries(
            Object.entries(input.document.events ?? {}).filter(([name]) => !names.has(name)),
          ),
        },
        pendingSites: input.pendingSites.filter((site) => !isEventSite(site, names)),
      };
