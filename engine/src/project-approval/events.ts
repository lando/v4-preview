import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { provenanceOf } from "@lando/landofile/provenance";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { valueOriginAt } from "@lando/sdk/landofile";
import type { EventStep, LoadScopedLandofile } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import {
  type DecideProjectApproval,
  confirmProjectHostApproval,
  requireProjectApproval,
} from "./authorize.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

interface ProjectEvent {
  readonly appRoot: string;
  readonly file: string;
  readonly event: string;
  readonly index: number;
  readonly step: EventStep;
}

type ProjectEventApproval = (input: ProjectEvent) => Effect.Effect<void, HostApprovalRequiredError>;

export const requireProjectEvent = Context.Reference<ProjectEventApproval | undefined>(
  "@lando/engine/requireProjectEvent",
  { defaultValue: () => undefined },
);

const requireCoveredEvent = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  input: ProjectEvent,
  options: {
    readonly explicit?: true;
    readonly explicitRoot?: string;
    readonly decide?: DecideProjectApproval;
  },
) {
  const { appRoot, file, event, index, step } = input;
  const items = [{ kind: "event-command", file, path: ["events", event, index] }] as const;
  const failure = () =>
    new HostApprovalRequiredError({
      appRoot,
      items,
      message: "Lando could not verify project approval for a host event.",
      remediation: "Review the event, then run `lando app:trust` or explicitly pass `--trust-project`.",
    });
  const root = Effect.tryPromise({ try: () => realpath(appRoot), catch: failure });
  yield* Effect.gen(function* () {
    const canonicalRoot = yield* root;
    const store = yield* makeHostApprovalStore(stateStore);
    yield* requireProjectApproval(
      store,
      {
        canonicalRoot,
        scope: `event:${event}:${index}`,
        digest: coveredContentDigest("event-command", [event, index, step]),
        items,
        verifyUnchanged: Effect.flatMap(root, (observed) =>
          observed === canonicalRoot ? Effect.void : Effect.fail(failure()),
        ),
      },
      options.explicit === true || options.explicitRoot === canonicalRoot
        ? () => Effect.succeed(true)
        : (options.decide ?? confirmProjectHostApproval),
    );
  }).pipe(mapFailures((error) => (error._tag === "HostApprovalRequiredError" ? error : failure())));
});

export const projectEventApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectEvent,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      return (input) =>
        requireCoveredEvent(stateStore, input, {
          ...(explicitRoot === undefined ? {} : { explicitRoot }),
          ...(decide === undefined ? {} : { decide }),
        });
    }),
  );

export const admitProjectEvents = Effect.fnUntraced(function* (landofile: LoadScopedLandofile) {
  const { appRoot } = landofile.context;
  const provenance = provenanceOf(landofile);
  const file = provenance?.landofilePath ?? join(appRoot, ".lando.yml");
  const store = yield* StateStore;
  const files = new Set<string>();
  for (const [event, steps] of Object.entries(landofile.document.events ?? {})) {
    for (const [index, step] of steps.entries()) {
      if (typeof step !== "object" || !("service" in step) || step.service !== ":host") continue;
      const source = provenance && valueOriginAt(provenance.origins, ["events", event, index]).source;
      yield* requireCoveredEvent(
        store,
        { appRoot, file: source?.file ?? file, event, index, step },
        { explicit: true },
      );
      files.add(source?.file ?? file);
    }
  }
  return [...files];
});
