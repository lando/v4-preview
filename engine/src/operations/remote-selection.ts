import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { RemoteError, RemoteProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppRemoteEntry,
  type LandofileShape,
  type RemoteEnvironment,
  suggestionForUnknownKey,
} from "@lando/sdk/schema";
import type { RedactionProfile } from "@lando/sdk/secrets";
import { RemoteSource, type RemoteSourceShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";

const unavailable = (requested?: string): RemoteProviderUnavailableError =>
  new RemoteProviderUnavailableError({
    message:
      requested === undefined
        ? "No RemoteSource is installed."
        : `No RemoteSource is installed for ${requested}.`,
    ...(requested === undefined ? {} : { requested }),
    installOptions: [
      "lando plugin:add <remote-source-plugin>",
      "lando setup --provider=<provider-with-remotes>",
    ],
    remediation: "Install a RemoteSource plugin for this remote, then rerun the command.",
  });

export const outputRedactor = Effect.fnUntraced(function* (profile: RedactionProfile) {
  const service = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: yield* resolveScopedHostEnv(process.env) };
  return service._tag === "Some"
    ? yield* service.value.forProfile(profile, options)
    : createStandaloneRedactor(profile, options);
});

export const remoteEntries = (landofile: LandofileShape): ReadonlyArray<AppRemoteEntry> =>
  Object.entries(landofile.remotes ?? {}).map(([name, config]) => ({ name, config }));

export const chooseRemote = Effect.fnUntraced(function* (
  landofile: LandofileShape,
  requested: string | undefined,
): Effect.fn.Return<AppRemoteEntry, RemoteProviderUnavailableError | RemoteError> {
  const entries = remoteEntries(landofile);
  if (requested === undefined && entries.length > 1) {
    const names = entries.map(({ name }) => name).sort();
    return yield* new RemoteError({
      message: `This app has ${names.length} remotes: ${names.join(", ")}.`,
      remediation: `Choose one with --remote=${names[0]}.`,
    });
  }
  const match = requested === undefined ? entries[0] : entries.find((entry) => entry.name === requested);
  if (match !== undefined) return match;
  if (requested !== undefined && entries.length > 0) {
    const names = entries.map(({ name }) => name).sort();
    const suggestion = suggestionForUnknownKey(requested, names);
    return yield* new RemoteError({
      remote: requested,
      message: `Unknown remote "${requested}". Available remotes: ${names.join(", ")}.`,
      remediation: `${suggestion ? `${suggestion} ` : ""}Select a configured name with --remote.`,
    });
  }
  const sourceOption = yield* Effect.serviceOption(RemoteSource);
  if (sourceOption._tag === "Some" && (requested === undefined || sourceOption.value.id === requested)) {
    return { name: sourceOption.value.id, config: { source: sourceOption.value.id } };
  }
  return yield* Effect.fail(unavailable(requested));
});

export const resolveRemoteSource = Effect.fnUntraced(function* (entry: AppRemoteEntry) {
  const source = yield* Effect.serviceOption(RemoteSource);
  if (source._tag === "None" || source.value.id !== entry.config.source)
    return yield* Effect.fail(unavailable(entry.config.source));
  return source.value;
});

export const redactEnvironments = Effect.fnUntraced(function* (environments: readonly RemoteEnvironment[]) {
  const redactor = yield* outputRedactor("secrets");
  return environments.map((environment) => ({
    ...environment,
    id: redactor.redactString(environment.id),
    ...(environment.label === undefined ? {} : { label: redactor.redactString(environment.label) }),
  }));
});

const selectorPart = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/u;

export const syncEnvironment = Effect.fnUntraced(function* (
  direction: "pull" | "push",
  entry: AppRemoteEntry,
  source: RemoteSourceShape,
) {
  const environments = yield* source.listEnvironments(entry.config);
  if (direction === "pull") {
    const candidates = environments.length === 1 ? environments : environments.filter((env) => env.default);
    const [only] = candidates;
    if (candidates.length === 1 && only?.id.trim()) return only.id;
  }
  const remote = entry.name;
  const list = `lando app:remote:env:list${selectorPart.test(remote) ? ` --remote=${remote}` : ""}`;
  const choices = environments.filter(({ id }) => id.trim());
  if (!choices.length)
    return yield* new RemoteError({
      remote,
      message: `Remote "${remote}" reported no environments.`,
      remediation: `Check the remote configuration and access, then run \`${list}\` before retrying.`,
    });
  const shown = yield* redactEnvironments(choices.slice(0, 5));
  const names = shown.map(({ id }) => (id.length > 64 ? `${id.slice(0, 61)}...` : id)).join(", ");
  const more = choices.length - shown.length;
  const example = shown.find(
    ({ id, protected: protectedEnv }) =>
      selectorPart.test(id) && !protectedEnv && !source.capabilities.protectedByDefault?.includes(id),
  );
  const reason =
    direction === "push"
      ? "Push requires an explicit environment"
      : "Pull needs an environment because there is no unique default";
  return yield* new RemoteError({
    remote,
    message: `${reason} for remote "${remote}". Available environments: ${names}${more ? ` (${more} more)` : ""}.`,
    remediation:
      example && selectorPart.test(remote)
        ? `Specify the environment, for example \`lando ${direction} ${remote}@${example.id}\`.`
        : `Run \`${list}\` and specify the target as \`lando ${direction} <remote>@<env>\`.`,
  });
});
