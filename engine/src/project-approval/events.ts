import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import type { ReachedText } from "@lando/landofile/host-code-text";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { EventStep } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import { type DecideProjectApproval, missingProjectApproval } from "./authorize.ts";
import { type HostCodeGrant, eventGrant, requireHostCodeGrants } from "./host-code.ts";
import { reportApprovals } from "./masking.ts";
import { type CoveredFile, outsideApproval } from "./outside-files.ts";
import { reviewProjectScript, scriptApproval } from "./scripts.ts";

/** What a step reaches beyond its own command. Each grant and script keeps its own approval. */
export interface ReachedHostCode {
  /** The places the step's own approval covers. */
  readonly files: readonly CoveredFile[];
  readonly runs: ReachedText;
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
  readonly shownSites: InvocationProgram;
  readonly reached?: ReachedHostCode;
}

type ProjectEventApproval = (input: ProjectEvent) => Effect.Effect<void, HostApprovalRequiredError>;

export const requireProjectEvent = Context.Reference<ProjectEventApproval | undefined>(
  "@lando/engine/requireProjectEvent",
  { defaultValue: () => undefined },
);

const stepGrant = ({ file, reached, ...step }: ProjectEvent) => {
  const files = reached?.files ?? [];
  return eventGrant(step, { file, path: ["events", step.event, step.index] }, files, {
    runs: reached?.runs,
    outside: files.flatMap(({ named, outside }) => outsideApproval(named.path, outside)),
  });
};

/** `step` is undefined when the plan no longer has it, so nobody can say what it would run. */
export const missingEventApproval = ({
  step,
  ...input
}: Omit<ProjectEvent, "step"> & { readonly step: EventStep | undefined }) =>
  Effect.flatMap(reportApprovals, (report) =>
    Effect.fail(
      missingProjectApproval(
        input.appRoot,
        report([
          ...(step === undefined
            ? ([
                { kind: "plan-exposure", file: input.file, path: ["events", input.event, input.index] },
              ] as const)
            : stepGrant({ ...input, step }).items),
          ...(input.reached?.grants ?? []).flatMap(({ items }) => items),
          ...(input.reached?.scripts ?? []).map(({ file }) => scriptApproval(file)),
        ]),
      ),
    ),
  );

export const projectEventApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectEvent,
    Effect.map(
      StateStore,
      (stateStore): ProjectEventApproval =>
        Effect.fnUntraced(function* (input: ProjectEvent) {
          const { appRoot, reached } = input;
          const scripts = yield* Effect.forEach(reached?.scripts ?? [], (script) =>
            reviewProjectScript(appRoot, script.file, script.relativePath),
          );
          yield* requireHostCodeGrants(
            stateStore,
            appRoot,
            [stepGrant(input), ...(reached?.grants ?? []), ...scripts],
            { explicitRoot, decide },
          );
        }),
    ),
  );
