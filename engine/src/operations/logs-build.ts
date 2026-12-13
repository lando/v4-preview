import type { AppPlanner, LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { PathsService, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";

import { planExistingApp } from "../landofile/app-resolution.ts";
import { advisoryAppSteps, appSteps } from "../services/build-app-plan.ts";
import { openArtifactBuildResults } from "../services/build-artifact-results.ts";
import { BuildOwner } from "../services/build-owner.ts";
import { type BuildResultEntry, openAppBuildResults } from "../services/build-results.ts";
import { makeBuildTranscriptAppDir, readBuildTranscriptLines } from "../services/build-transcript.ts";
import {
  type LogsAppError,
  type LogsAppLine,
  type LogsAppOptions,
  type LogsAppResult,
  selectLogServices,
} from "./logs.ts";

const BUILD_SOURCE = "build";

export type BuildLogsAppOptions = Pick<LogsAppOptions, "services" | "tail">;

export type BuildLogsAppResult = LogsAppResult & {
  readonly lines: ReadonlyArray<LogsAppLine>;
};

const latestEntryFor = (
  entries: ReadonlyArray<BuildResultEntry>,
  input: {
    readonly service: BuildResultEntry["service"];
    readonly phase: "app" | "artifact";
    readonly step?: string;
  },
): BuildResultEntry | undefined => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry !== undefined &&
      entry.service === input.service &&
      entry.phase === input.phase &&
      (entry.phase === "app" ? entry.step : undefined) === input.step
    ) {
      return entry;
    }
  }
  return undefined;
};

/**
 * Print the recorded output of an app's most recent build. Plans from the current Landofile, so a
 * service whose first image build failed is still selectable; no provider is selected or contacted,
 * and nothing is created, so creation-only capability refusals do not apply.
 */
export const buildLogsApp = Effect.fn("AppOperation.buildLogs")(function* (
  options: BuildLogsAppOptions = {},
): Effect.fn.Return<
  BuildLogsAppResult,
  LogsAppError,
  AppPlanner | LandofileService | RuntimeProviderRegistry | PathsService | StateStore
> {
  const { plan } = yield* planExistingApp;
  const paths = yield* PathsService;
  const stateStore = yield* StateStore;
  const services = yield* selectLogServices(plan, options.services);
  // `lando logs` plans the app in the current directory, which is never a scratch app.
  const owner = BuildOwner.fromPlan(plan);
  const bucket = yield* openAppBuildResults(stateStore, owner);
  const entries = [
    ...((yield* bucket.get) ?? []),
    ...((yield* (yield* openArtifactBuildResults(stateStore)).get)?.results ?? []).filter(
      (entry) => entry.owner === owner.key,
    ),
  ];
  const appDir = makeBuildTranscriptAppDir({
    userDataRoot: paths.roots.userDataRoot,
    owner,
  });
  const lines: LogsAppLine[] = [];
  // Advisory steps keep their output out of the start, so their transcripts are read here.
  const steps = [...advisoryAppSteps(plan), ...appSteps(plan)];

  const append = Effect.fnUntraced(function* (entry: BuildResultEntry, source: string) {
    const transcript = yield* readBuildTranscriptLines({
      providerId: String(plan.provider),
      userDataRoot: paths.roots.userDataRoot,
      appDir,
      path: entry.transcriptPath,
      ...(options.tail === undefined ? {} : { tail: options.tail }),
    });
    if (transcript === undefined) return;
    for (const line of transcript) {
      lines.push({ service: String(entry.service), stream: "stdout", line, source });
    }
  });

  for (const service of services) {
    const artifact = latestEntryFor(entries, { service: service.name, phase: "artifact" });
    if (artifact !== undefined) yield* append(artifact, BUILD_SOURCE);
    for (const { step } of steps) {
      if (step.service !== service.name) continue;
      const entry = latestEntryFor(entries, { service: service.name, phase: "app", step: step.id });
      if (entry !== undefined) yield* append(entry, `${BUILD_SOURCE}:${step.id}`);
    }
  }

  return { app: plan.name, lines };
});
