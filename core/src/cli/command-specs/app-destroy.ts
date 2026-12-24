import { resolve } from "node:path";
import { destroyApp, destroyAppAtRoot } from "@lando/engine/operations/destroy";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { DestroyAppResult, ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { buildDestroyAppDocument, renderPlainDestroyAppResult } from "../commands/destroy";
import { publishShutdownWarnings } from "../commands/shutdown-summary";
import { uiDocumentResult } from "../renderer-boundary";
import { confirmCommand } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringFlag } from "../spec/input-coercion";

const validateDestroyFlags = (
  flags: Readonly<Record<string, unknown>>,
): CommandInputValidationError | undefined => {
  if (!booleanFlag(flags, "keep-data")) return undefined;
  const conflicts = dataRemovalFlags(flags);
  if (conflicts.length === 0) return undefined;
  return new CommandInputValidationError({
    target: "app:destroy",
    field: "keep-data",
    kind: "flag",
    reason: "conflict",
    message: `lando destroy: --keep-data cannot be combined with ${conflicts.join(" or ")}.`,
    remediation:
      "Keep --keep-data and remove --volumes and --purge, or omit --keep-data to delete named data volumes.",
  });
};

const dataRemovalFlags = (flags: Readonly<Record<string, unknown>>): readonly string[] =>
  ["volumes", "purge"].filter((flag) => booleanFlag(flags, flag)).map((flag) => `--${flag}`);

const destroyQuestion = (
  target: { readonly root: string | undefined; readonly provider: string | undefined },
  deletes: { readonly volumes: boolean; readonly purgeSnapshots: boolean; readonly purgeCaches: boolean },
  replaces: readonly string[],
) => {
  const { root, provider } = target;
  const removed = [
    "containers and networks, including container writable layers and unused anonymous volumes",
  ];
  const kept = root === undefined ? ["host project files"] : [];
  const data = deletes.volumes ? removed : kept;
  data.push("app and service data volumes (including databases)");
  if (root !== undefined) data.push("retained file-sync copies, if present");
  if (deletes.purgeSnapshots)
    removed.push("saved snapshots and leftover snapshot files, including SQLite recovery files");
  else kept.push("saved snapshots");
  if (deletes.purgeCaches) removed.push("unused shared cache volumes and this app's unused built images");
  else kept.push("shared cache volumes and reusable built images");
  if (root !== undefined && provider === undefined)
    removed.push("shell history, app caches, worker logs, and any unfinished config update");

  const subject = root === undefined ? "this app" : `the app left by ${root}`;
  const lines = [
    `Delete: ${removed.join("; ")}.`,
    `Keep: ${kept.join("; ") || "no data, snapshots, or caches explicitly retained"}.`,
  ];
  if (root !== undefined) lines.push("File-sync copies may be the only copy of your project files.");
  if (deletes.purgeSnapshots && provider !== undefined)
    lines.push("Purge includes this folder's snapshots on other providers.");
  if (deletes.volumes) {
    const instead = replaces.length === 0 ? "" : ` instead of ${replaces.join(" and ")}`;
    lines.push(
      `Databases stored in these volumes will be lost. To keep named data volumes, rerun with --keep-data${instead}.`,
    );
  }
  lines.push(`Destroy ${subject}${provider === undefined ? "" : ` on provider ${provider}`}?`);
  return { message: lines.join("\n"), steps: removed.map((item) => `Delete ${item}.`) };
};

export const runDestroyCommand = Effect.fn("DestroyCommand.run")(function* (input: unknown) {
  const flags = specFlagsOf(input);
  const error = validateDestroyFlags(flags);
  if (error !== undefined) return yield* error;
  const rootFlag = stringFlag(flags, "root");
  const root = rootFlag === undefined ? undefined : resolve((yield* CliInvocation).cwd, rootFlag);
  const provider = stringFlag(flags, "provider");
  const options = {
    ...(provider === undefined ? {} : { providerId: ProviderId.make(provider) }),
    volumes: !booleanFlag(flags, "keep-data"),
    purgeCaches: booleanFlag(flags, "purge-caches"),
    purgeSnapshots: booleanFlag(flags, "purge"),
    yes: booleanFlag(flags, "yes"),
  };
  yield* confirmCommand(input, {
    commandId: "app:destroy",
    ...destroyQuestion({ root, provider }, options, dataRemovalFlags(flags)),
  });
  const result = yield* root === undefined ? destroyApp(options) : destroyAppAtRoot(root, options);
  yield* publishShutdownWarnings(result);
  return result;
});

export const destroySpec: LandoCommandSpec<DestroyAppResult> = {
  ...builtInMeta("app:destroy"),
  resultSchema: DestroyAppResult,
  validateInput: (input) => validateDestroyFlags(specFlagsOf(input)),
  run: runDestroyCommand,
  render: (result) =>
    uiDocumentResult(buildDestroyAppDocument(result), () => renderPlainDestroyAppResult(result)),
};
