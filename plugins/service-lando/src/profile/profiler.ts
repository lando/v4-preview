import { mapFailures } from "@lando/sdk/command-result";
import { enginePlacementMismatch } from "@lando/sdk/engine-placement";
import { AppNotRunningError } from "@lando/sdk/errors";
import { RuntimeProviderRegistry, UserAppResolver } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";

import {
  ProfileNotFoundError,
  ProfileReadError,
  ProfileStorageUnsupportedError,
  ProfilerNotRunningError,
  ProfilerServiceError,
} from "./errors.ts";
import { type ReadRequest, ReaderAnswer, profileReaderCommand } from "./reader.ts";
import type { ProfileListResult, ProfileRun, ProfileShowResult, ProfileSort, StoredRun } from "./schemas.ts";

const TURN_ON =
  "Set `xhprof: true` on your PHP service and add a service with `type: xhgui` to your Landofile, then run `lando start`.";

/** The running app's one XHGui service. Never starts anything. */
const findProfiler = Effect.fn("Profile.findProfiler")(function* () {
  const landofile = yield* (yield* UserAppResolver).current;
  const { appRoot } = landofile.context;
  const app = landofile.document.name ?? appRoot;
  const registry = yield* RuntimeProviderRegistry;
  const discovered = yield* registry.resolveAppliedPlan(appRoot, undefined, "exact");
  const recorded = discovered === undefined ? undefined : yield* registry.readAppliedPlanStrict(discovered);
  const plan =
    recorded !== undefined &&
    discovered !== undefined &&
    (recorded.identity?.appRoot ?? recorded.root) === (discovered.identity?.appRoot ?? discovered.root)
      ? recorded
      : undefined;
  const applied = Object.values(plan?.services ?? {}).filter((service) => service.type === "xhgui");
  const [profiler, ...others] = applied;
  if (plan === undefined || profiler === undefined) {
    const declared = Object.entries(landofile.document.services ?? {}).find(
      ([, service]) => service.type === "xhgui",
    );
    if (declared === undefined) {
      return yield* new ProfilerServiceError({
        message: `App ${app} has no XHGui service, so it stores no profiles.`,
        services: [],
        remediation: TURN_ON,
      });
    }
    if (plan === undefined) {
      return yield* new AppNotRunningError({
        message: `App ${app} has not been started, so it has no profiles yet.`,
        app,
        reason: "not-started",
        remediation: "Run `lando start`, open a page of your app, then retry.",
      });
    }
    const [name] = declared;
    return yield* new ProfilerNotRunningError({
      message: `Service ${name} was added to the Landofile after the app started.`,
      service: name,
      state: "not-applied",
      remediation: "Run `lando start`, open a page of your app, then retry.",
    });
  }
  if (others.length > 0) {
    const names = applied.map(({ name }) => String(name));
    return yield* new ProfilerServiceError({
      message: `App ${app} has more than one XHGui service: ${names.join(", ")}.`,
      services: names,
      remediation: "Keep one of them in your Landofile, then run `lando start`.",
    });
  }
  const provider = yield* registry.select(plan);
  const mismatch = enginePlacementMismatch({ provider, kind: "user", records: [plan] });
  if (mismatch !== undefined) return yield* mismatch;
  const service = profiler.name;
  const target = { app: plan.id, service, plan };
  const { status } = yield* provider.inspect(target);
  if (status !== "running") {
    return yield* new ProfilerNotRunningError({
      message: `Service ${service}, which stores the profiles, is not running (container state: ${status}).`,
      service,
      state: status,
      remediation: `Run \`lando start -s ${service}\`, then retry.`,
    });
  }
  return {
    service,
    exec: (command: ReadonlyArray<string>) => provider.exec(target, { command }),
  };
});

const readProfiles = Effect.fn("Profile.read")(function* (request: ReadRequest) {
  const { service, exec } = yield* findProfiler();
  const { exitCode, stdout, stderr } = yield* exec(profileReaderCommand(request));
  const unreadable = (reason: string) =>
    new ProfileReadError({
      message: `Lando could not read the profiles in ${service}: ${reason}`,
      service,
      exitCode,
      remediation: `Read \`lando logs -s ${service}\` for the cause, then retry.`,
    });
  if (exitCode !== 0) {
    return yield* unreadable(stderr.trim() || `its PHP exited with code ${exitCode}.`);
  }
  const answer = yield* Schema.decodeUnknownEffect(ReaderAnswer)(stdout).pipe(
    mapFailures(() => unreadable("its answer was not in the expected form.")),
  );
  switch (answer.status) {
    case "read":
      return { service, ...answer };
    case "unsupported":
      return yield* new ProfileStorageUnsupportedError({
        message: `Lando reads profiles from XHGui's SQLite file, but ${service} stores them elsewhere (${answer.storage}).`,
        service,
        storage: answer.storage,
        remediation: `Open ${service}'s URL from \`lando info\` to read them there, or remove XHGUI_SAVE_HANDLER and XHGUI_PDO_DSN from its environment and run \`lando start\`.`,
      });
    default:
      return answer satisfies never;
  }
});

const toRun = ({ method, startedAtSeconds, ...run }: StoredRun): ProfileRun => ({
  ...run,
  ...(method === null ? {} : { method }),
  startedAt: DateTime.formatIso(DateTime.makeUnsafe(Math.round(startedAtSeconds * 1000))),
});

export const listProfiles = Effect.fn("Profile.list")(function* (limit: number) {
  const { service, total, runs } = yield* readProfiles({ kind: "list", limit });
  const result: ProfileListResult = { service, total, runs: runs.map(toRun) };
  return result;
});

export const showProfile = Effect.fn("Profile.show")(function* (input: {
  readonly id: string | undefined;
  readonly sort: ProfileSort;
  readonly limit: number;
}) {
  const { service, runs, functions = [] } = yield* readProfiles({ kind: "show", ...input });
  const [run] = runs;
  if (run === undefined) {
    return yield* input.id === undefined
      ? new ProfileNotFoundError({
          message: `${service} has no profiles yet.`,
          service,
          remediation: NO_PROFILES_HINT,
        })
      : new ProfileNotFoundError({
          message: `${service} has no profile with the id ${input.id}.`,
          service,
          id: input.id,
          remediation: "Run `lando profile:list` to see the ids.",
        });
  }
  return {
    service,
    run: toRun(run),
    sort: input.sort,
    totalCalls: functions[0]?.totalCalls ?? 0,
    totalFunctions: functions[0]?.totalFunctions ?? 0,
    functions: functions.map(({ totalCalls: _calls, totalFunctions: _functions, ...entry }) => entry),
  } satisfies ProfileShowResult;
});

export const NO_PROFILES_HINT =
  "Open a page of your app, then retry. If nothing appears, run `lando xhprof status`.";
