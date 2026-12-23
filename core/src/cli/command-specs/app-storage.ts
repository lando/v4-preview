import {
  type IncompleteStartCommand,
  withIncompleteStartNotice,
} from "@lando/engine/operations/start-incomplete-notice";
import { listAppStorage } from "@lando/engine/operations/storage-list";
import { previewStoragePrune, pruneAppStorage } from "@lando/engine/operations/storage-prune";
import { previewAppStorageReset, resetAppStorage } from "@lando/engine/operations/storage-reset-app";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { RedactionService } from "@lando/redaction/service";
import type { ResetStorageOptions } from "@lando/sdk/app";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  ServiceName,
  StorageListResult,
  StoragePruneResult,
  StorageResetAppResult,
  StreamFrame,
} from "@lando/sdk/schema";
import { DateTime, Effect, Result, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { refreshAppCache } from "../commands/app-cache-refresh";
import {
  renderStorageListResult,
  renderStorageResetResult,
  storageResetConfirmation,
} from "../commands/storage";
import { renderStoragePruneResult, storagePruneConfirmation } from "../commands/storage-prune";
import { canConfirmCommand, confirmCommand } from "../require-confirmation";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag } from "../spec/input-coercion";

export const storageListSpec = {
  ...builtInMeta("app:storage:list"),
  resultSchema: StorageListResult,
  run: () => listAppStorage(),
  render: renderStorageListResult,
} satisfies LandoCommandSpec<StorageListResult>;

const runStoragePruneCommand = Effect.fn("StoragePruneCommand.run")(function* (input: unknown) {
  const signal = extractSpecAbortSignal(input);
  const options = signal === undefined ? {} : { signal };
  const flags = specFlagsOf(input);
  if (flags.approve !== undefined)
    return yield* pruneAppStorage({ ...options, approved: stringArrayFlag(flags, "approve") });
  if (booleanFlag(flags, "yes")) return yield* pruneAppStorage(options);
  const interactive = yield* canConfirmCommand(input);
  const preview = yield* previewStoragePrune(undefined, interactive ? { prepare: true } : undefined);
  if (preview.volumes.length === 0)
    return { app: preview.app, containersRemoved: [], removed: [], skipped: [] };
  const approved = preview.volumes.flatMap(({ approval }) => (approval === undefined ? [] : [approval]));
  if (approved.length > 0) {
    const redaction = yield* RedactionService;
    const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
    yield* confirmCommand(input, {
      commandId: "app:storage:prune",
      message: storagePruneConfirmation(preview, redactor, DateTime.zoneMakeLocal()),
    });
  }
  return yield* pruneAppStorage({ ...options, approved }, preview.target);
});

export const storagePruneSpec = {
  ...builtInMeta("app:storage:prune"),
  resultSchema: StoragePruneResult,
  run: runStoragePruneCommand,
  completion: (result) => commandCompletionFromExitCode(result.unmatchedApprovals?.length ? 1 : 0),
  render: renderStoragePruneResult,
} satisfies LandoCommandSpec<StoragePruneResult>;

const resetId = "app:storage:reset";
const nonEmptyValues = Schema.decodeUnknownResult(
  Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/\S/u))),
);
const repeatable = (value: unknown) => nonEmptyValues(typeof value === "string" ? [value] : value);

const selectionError = (field: "service" | "path") =>
  new CommandInputValidationError({
    target: resetId,
    field,
    kind: "flag",
    reason: "required",
    message: `storage:reset requires a nonempty value for --${field}.`,
    remediation: "Run `lando storage:reset --service SERVICE` with `--path PATH` to target a mount.",
  });

type ResetSelection = Pick<ResetStorageOptions, "services" | "scope">;

const selectionFromFlags = (
  flags: Readonly<Record<string, unknown>>,
): Result.Result<ResetSelection, CommandInputValidationError> => {
  const services = repeatable(flags.service);
  if (Result.isFailure(services)) return Result.fail(selectionError("service"));
  const [first, ...rest] = services.success;
  const selected: ResetStorageOptions["services"] = [
    ServiceName.make(first),
    ...rest.map((name) => ServiceName.make(name)),
  ];
  if (flags.path === undefined) return Result.succeed({ services: selected, scope: { kind: "service" } });
  const targets = repeatable(flags.path);
  if (Result.isFailure(targets)) return Result.fail(selectionError("path"));
  return Result.succeed({
    services: selected,
    scope: { kind: "targets", targets: targets.success },
  });
};

const validateResetInput = (input: unknown) => {
  const result = selectionFromFlags(specFlagsOf(input));
  return Result.isFailure(result) ? result.failure : undefined;
};

const runStorageResetCommand = Effect.fn("StorageResetCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const selection = yield* Effect.fromResult(selectionFromFlags(flags));
  const { services, scope } = selection;
  const signal = extractSpecAbortSignal(input);
  const options = { services, scope, ...(signal === undefined ? {} : { signal }) };
  const notice: IncompleteStartCommand = {
    verb: "storage:reset",
    services,
    ...(scope.kind === "targets" ? { paths: scope.targets } : {}),
  };
  if (booleanFlag(flags, "yes"))
    return yield* withIncompleteStartNotice(
      Effect.andThen(refreshAppCache({ capabilities: "live", purpose: "create" }), resetAppStorage(options)),
      notice,
    );
  const preview = yield* previewAppStorageReset(options);
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
  yield* confirmCommand(input, {
    commandId: resetId,
    message: storageResetConfirmation(preview, redactor),
  });
  return yield* withIncompleteStartNotice(
    Effect.andThen(
      refreshAppCache({ capabilities: "live", purpose: "create", cwd: preview.target.root }),
      resetAppStorage(options, undefined, undefined, { reviewed: preview }),
    ),
    notice,
  );
});

export const storageResetSpec = {
  ...builtInMeta("app:storage:reset"),
  streaming: StreamFrame,
  resultSchema: StorageResetAppResult,
  validateInput: validateResetInput,
  bindInput: (input) => {
    const error = validateResetInput(input);
    return error === undefined ? Effect.succeed(input) : Effect.fail(error);
  },
  run: runStorageResetCommand,
  render: (result, _input, ctx) => renderStorageResetResult(result, ctx),
} satisfies LandoCommandSpec<StorageResetAppResult> & Pick<McpCommandSpec, "bindInput">;
