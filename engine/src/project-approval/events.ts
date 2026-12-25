import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { EventStep } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import { type DecideProjectApproval, missingProjectApproval } from "./authorize.ts";
import { type HostCodeGrant, eventGrant, requireHostCodeGrants } from "./host-code.ts";
import type { CoveredFile } from "./outside-files.ts";
import { reviewProjectScript } from "./scripts.ts";

/** What a step reaches beyond its own command. Each grant and script keeps its own approval. */
export interface ReachedHostCode {
  /** The outside file the step's own approval covers. */
  readonly file?: CoveredFile | undefined;
  readonly grants: readonly HostCodeGrant[];
  readonly scripts: readonly { readonly file: string; readonly relativePath: string }[];
}

interface ProjectEvent {
  readonly appRoot: string;
  readonly file: string;
  readonly event: string;
  readonly index: number;
  readonly step: EventStep;
  /** The step's own sites, relative to it. */
  readonly sites: InvocationProgram;
  readonly reached?: ReachedHostCode;
}

type ProjectEventApproval = (input: ProjectEvent) => Effect.Effect<void, HostApprovalRequiredError>;

export const requireProjectEvent = Context.Reference<ProjectEventApproval | undefined>(
  "@lando/engine/requireProjectEvent",
  { defaultValue: () => undefined },
);

export const missingEventApproval = (
  { appRoot, file, event, index }: Omit<ProjectEvent, "step" | "sites" | "reached">,
  reached: Pick<ReachedHostCode, "grants" | "scripts"> = { grants: [], scripts: [] },
) =>
  missingProjectApproval(appRoot, [
    { kind: "event-command", file, path: ["events", event, index] },
    ...reached.grants.flatMap(({ items }) => items),
    ...reached.scripts.map((script) => ({ kind: "script", file: script.file, path: [] })),
  ]);

export const projectEventApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectEvent,
    Effect.map(
      StateStore,
      (stateStore): ProjectEventApproval =>
        Effect.fnUntraced(function* ({ appRoot, file, event, index, step, sites, reached }: ProjectEvent) {
          const own = eventGrant(
            { event, index, step, sites },
            { file, path: ["events", event, index] },
            reached?.file,
          );
          const scripts = yield* Effect.forEach(reached?.scripts ?? [], (script) =>
            reviewProjectScript(appRoot, script.file, script.relativePath),
          );
          yield* requireHostCodeGrants(stateStore, appRoot, [own, ...(reached?.grants ?? []), ...scripts], {
            explicitRoot,
            decide,
          });
        }),
    ),
  );
