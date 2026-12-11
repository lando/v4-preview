import {
  type IncompleteStartCommand,
  withIncompleteStartNotice,
} from "@lando/engine/operations/start-incomplete-notice";
import { previewAppStorageReset, resetAppStorage } from "@lando/engine/operations/storage-reset-app";
import type { McpCommandSpec } from "@lando/mcp/registry";
import { RedactionService } from "@lando/redaction/service";
import type { ResetStorageOptions } from "@lando/sdk/app";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { ServiceName, StorageResetAppResult, StreamFrame } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { CliInvocation } from "../../../../runtime/invocation-context";
import { refreshAppCache } from "../../../commands/app-cache-refresh";
import { renderStorageResetResult, storageResetConfirmation } from "../../../commands/storage";
import { requireConfirmation } from "../../../require-confirmation";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../../spec/command-base";
import { yesFlag } from "../../../spec/confirmation-flag";
import { booleanFlag, specFlagsOf } from "../../../spec/input-coercion";
import { Flags } from "../../../spec/metadata";

const id = "app:storage:reset";
const nonEmptyValues = Schema.decodeUnknownResult(
  Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/\S/u))),
);
const repeatable = (value: unknown) => nonEmptyValues(typeof value === "string" ? [value] : value);

const selectionError = (field: "service" | "path") =>
  new CommandInputValidationError({
    target: id,
    field,
    kind: "flag",
    reason: "required",
    message: `storage:reset requires a nonempty value for --${field}.`,
    remediation: "Run `lando storage:reset --service SERVICE` with `--path PATH` to target a mount.",
  });

type Selection = Pick<ResetStorageOptions, "services" | "scope">;

const selectionFromFlags = (
  flags: Readonly<Record<string, unknown>>,
): Result.Result<Selection, CommandInputValidationError> => {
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

const validateInput = (input: unknown) => {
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
  // Like rebuild, confirmation precedes the operation: a declined prompt is not an incomplete reset.
  if (booleanFlag(flags, "yes"))
    return yield* withIncompleteStartNotice(
      Effect.andThen(refreshAppCache({ capabilities: "live" }), resetAppStorage(options)),
      notice,
    );
  const preview = yield* previewAppStorageReset(options);
  const redaction = yield* RedactionService;
  const redactor = yield* redaction.forProfile("secrets", { sourceEnv: (yield* CliInvocation).env });
  yield* requireConfirmation({ yes: false, message: storageResetConfirmation(preview, redactor) });
  return yield* withIncompleteStartNotice(
    Effect.andThen(
      refreshAppCache({ capabilities: "live", cwd: preview.target.root }),
      resetAppStorage(options, undefined, undefined, { reviewed: preview }),
    ),
    notice,
  );
});

export const storageResetSpec = {
  id,
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  summary: "Replace selected services' data volumes and start on fresh storage.",
  usage: "--service SERVICE [--path PATH] [--yes]",
  flags: {
    service: Flags.string({
      char: "s",
      required: true,
      allowEmpty: true,
      multiple: true,
      description: "Select a service whose storage to reset (repeatable).",
    }),
    path: Flags.string({
      multiple: true,
      description: "Reset only the volume mounted at this container path (repeatable).",
    }),
    yes: yesFlag("Skip confirmation. Lando takes no snapshot; export wanted data first."),
  },
  streaming: StreamFrame,
  resultSchema: StorageResetAppResult,
  validateInput,
  bindInput: (input) => {
    const error = validateInput(input);
    return error === undefined ? Effect.succeed(input) : Effect.fail(error);
  },
  run: runStorageResetCommand,
  render: (result, _input, ctx) => renderStorageResetResult(result, ctx),
} satisfies LandoCommandSpec<StorageResetAppResult> & Pick<McpCommandSpec, "bindInput">;
