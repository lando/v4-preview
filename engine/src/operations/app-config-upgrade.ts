import { provenanceOf } from "@lando/landofile/provenance";
import { mapFailures } from "@lando/sdk/command-result";
import {
  ConfigUpgradeBlockedError,
  ConfigUpgradeNotFoundError,
  LandofileWriteValidationError,
  NotImplementedError,
} from "@lando/sdk/errors";
import {
  type ConfigUpgrade,
  type ConfigUpgradeApplyResult,
  type ConfigUpgradeCommandResult,
  type LoadScopedLandofile,
  formatValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import {
  type NeededEdit,
  isNeeded,
  listConfigUpgrades,
  neededEdits,
  shownChanges,
} from "../config-upgrade/evaluate.ts";
import { registeredConfigUpgrades } from "../config-upgrade/registry.ts";
import {
  dismissConfigUpgrade,
  markConfigUpgradesShown,
  readConfigUpgradeStates,
} from "../config-upgrade/state.ts";
import { type AppConfigTarget, appConfigTarget } from "../config-write/app-config-file.ts";
import { prepareBatchEdit } from "../config-write/batch-edit.ts";
import { persistMutation, validateWrite } from "../config-write/document.ts";
import { mutateConfig } from "../config-write/mutation.ts";
import { writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import { loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import { withReadOnlyLandofile } from "../services/landofile-live.ts";
import { mutationRoot } from "./app-config-write.ts";
import { appConfigDocument, appConfigStore } from "./app-config-write-document.ts";
import { warnSavedConfigFindings } from "./app-config-write-findings.ts";

export interface AppConfigUpgradeOptions {
  readonly cwd?: string;
  readonly id?: string;
  readonly dryRun?: boolean;
  readonly local?: boolean;
  readonly dismiss?: boolean;
}

const loadLandofile = (root: string) =>
  Effect.flatMap(LandofileService, (service) => loadUserLandofileAt(service, root));

/** The same change for someone editing the file themselves, one step per line. */
const byHand = (edits: readonly NeededEdit[]): string =>
  shownChanges(edits)
    .map(({ op, path, value }) =>
      op === "set" ? `Set \`${path}\` to ${JSON.stringify(value)}.` : `Remove \`${path}\`.`,
    )
    .join("\n");

/** The file whose layer decides what the Landofile has at `path`: the value, or the parent that hides it. */
const decidingFile = (landofile: LoadScopedLandofile, { path }: NeededEdit): string | undefined => {
  let node = provenanceOf(landofile)?.origins;
  for (const key of path) {
    const child = node?.children.get(key);
    if (child === undefined) break;
    node = child;
  }
  return node?.source.file;
};

const blocked = (
  upgrade: ConfigUpgrade,
  target: AppConfigTarget,
  landofile: LoadScopedLandofile,
  attempted: { readonly remaining: readonly [NeededEdit, ...NeededEdit[]]; readonly removes: boolean },
) => {
  const { id } = upgrade;
  const { file, root, local } = target;
  const { remaining, removes } = attempted;
  const [first] = remaining;
  const decided = decidingFile(landofile, first);
  const source = decided === file ? undefined : decided;
  const path = formatValidationIssuePath(first.path);
  const command = `lando app:config:upgrade ${id}`;
  // Switching files helps only if the other file decides everything left and this one holds nothing to remove.
  const other = appConfigTarget(root, local ? "canonical" : "local");
  const switchFile =
    !removes && remaining.every((edit) => decidingFile(landofile, edit) === other.file)
      ? `Run \`${command}${local ? "" : " --local"}\` to write ${other.file} instead.`
      : undefined;
  const owner = source ?? "another part of the Landofile";
  return new ConfigUpgradeBlockedError({
    id,
    path,
    file,
    ...(source === undefined ? {} : { source }),
    message:
      first.op === "unset"
        ? `\`${path}\` is set in ${owner}, so editing ${file} would not remove it. Nothing was written.`
        : `${owner} overrides \`${path}\`, so setting it in ${file} would have no effect. Nothing was written.`,
    remediation:
      switchFile ??
      (source === undefined
        ? byHand(remaining)
        : [
            `Edit ${source} by hand:`,
            byHand(remaining.filter((edit) => decidingFile(landofile, edit) === source)),
            `Then run \`${command}${local ? " --local" : ""}\` again.`,
          ].join("\n")),
  });
};

const applyConfigUpgrade = Effect.fnUntraced(function* (
  target: AppConfigTarget,
  upgrade: ConfigUpgrade,
  dryRun: boolean,
) {
  const { root, file } = target;
  const unchanged: ConfigUpgradeApplyResult = {
    id: upgrade.id,
    changed: false,
    dryRun,
    filePath: file,
    changes: [],
  };
  const needed = Effect.map(loadLandofile(root), ({ document }) => neededEdits(document, upgrade));
  const outcome = yield* mutateConfig(appConfigStore(target), { dryRun }, (attempt) =>
    Effect.gen(function* () {
      // Validating the candidate reports the Landofile's own warnings again.
      const { value: edits } = yield* captureCommandWarnings(needed);
      if (edits.length === 0) return { result: unchanged, changedPaths: [], remainingIssues: [] };
      const document = appConfigDocument(target, attempt, { verb: "set" });
      const text = yield* document.readText;
      const tree = yield* document.syntax.parse(text);
      const candidate = yield* prepareBatchEdit({
        ...document,
        source: text,
        tree,
        entries: edits.map(({ op, path, value }) => {
          const key = formatValidationIssuePath(path);
          return op === "unset" ? { key, operation: op } : { key, value };
        }),
        refuse: (index, cause) => {
          const message = `Lando cannot make this change in ${file} without affecting other parts of its YAML, such as a shared anchor.`;
          return (
            cause ??
            new LandofileWriteValidationError({
              file,
              message,
              issues: [validationIssue(edits[index]?.path ?? [], message)],
              remediation: "The file was left unchanged.",
            })
          );
        },
      }).pipe(
        mapFailures((error) =>
          error instanceof LandofileWriteValidationError
            ? new LandofileWriteValidationError({
                message: error.message,
                file: error.file,
                ...(error.path === undefined ? {} : { path: error.path }),
                issues: error.issues,
                remediation: `${error.remediation}\nEdit ${file} by hand:\n${byHand(edits)}`,
              })
            : error,
        ),
      );
      const evaluated = yield* validateWrite(
        { ...document, dryRun },
        {
          original: { text, tree },
          candidate,
          paths: [...candidate.targets, ...candidate.paths],
        },
      );
      const { decoded, remainingIssues, warnings, omitted } = evaluated;
      const landofile = Result.getOrUndefined(decoded);
      if (evaluated.blocking.length > 0 || landofile === undefined)
        return yield* writeValidationErrorFromIssues({
          file,
          issues: evaluated.blocking.length > 0 ? evaluated.blocking : remainingIssues,
        });
      const [first, ...others] = edits.filter((edit) => isNeeded(landofile.document, edit));
      if (first !== undefined)
        return yield* blocked(upgrade, target, landofile, {
          remaining: [first, ...others],
          removes: candidate.changedIndexes.some((index) => edits[index]?.op === "unset"),
        });
      yield* persistMutation(document, {
        text: candidate.text,
        shouldWrite: !dryRun,
        decoded,
        remainingIssues,
        warnings,
        omitted,
      });
      return {
        result: { ...unchanged, changed: true, changes: shownChanges(edits) },
        changedPaths: candidate.paths.map(formatValidationIssuePath),
        remainingIssues,
      };
    }),
  ).pipe(
    // The file is TypeScript, templated, or a link, which is no problem when nothing is left to change.
    Effect.catchTag("NotImplementedError", (error) =>
      Effect.flatMap(needed, (edits) =>
        edits.length === 0
          ? Effect.succeed({ result: unchanged, changedPaths: [], remainingIssues: [] })
          : Effect.fail(
              new NotImplementedError({
                message: error.message,
                commandId: "app:config:upgrade",
                // It already says which file to edit: a TypeScript source, a template, or a link target.
                remediation: `${error.remediation}\n${byHand(edits)}`,
              }),
            ),
      ),
    ),
  );
  const { result, changedPaths, remainingIssues } = outcome;
  if (result.changed && !dryRun)
    yield* warnSavedConfigFindings({
      root,
      file,
      changedPaths,
      reported: remainingIssues,
    });
  return result;
});

export const listAppConfigUpgrades = Effect.fn("AppConfig.listUpgrades")(function* (cwd?: string) {
  const upgrades = yield* registeredConfigUpgrades;
  const root = yield* mutationRoot(cwd);
  const { document } = yield* loadLandofile(root);
  return listConfigUpgrades(document, upgrades, yield* readConfigUpgradeStates(root));
});

export const appConfigUpgrade = Effect.fn("AppConfig.upgrade")(function* (options: AppConfigUpgradeOptions) {
  const { cwd, id } = options;
  if (id === undefined) {
    const result: ConfigUpgradeCommandResult = { upgrades: yield* listAppConfigUpgrades(cwd) };
    return result;
  }
  const upgrade = (yield* registeredConfigUpgrades).find((entry) => entry.id === id);
  if (upgrade === undefined)
    return yield* new ConfigUpgradeNotFoundError({
      message: `No loaded plugin has a config upgrade named ${id}.`,
      id,
      remediation: "Run `lando app:config:upgrade` to list the upgrades for this app.",
    });
  const root = yield* mutationRoot(cwd);
  if (options.dismiss === true) {
    yield* dismissConfigUpgrade(root, id);
    const result: ConfigUpgradeCommandResult = { id, dismissed: true };
    return result;
  }
  const target = appConfigTarget(root, options.local === true ? "local" : "canonical");
  return yield* applyConfigUpgrade(target, upgrade, options.dryRun === true);
});

/**
 * Pass the pending upgrades this app was never told about to `show`, then record them as shown.
 * The Landofile is not loaded unless a registered upgrade is new to the app.
 */
export const noticeConfigUpgrades = Effect.fn("AppConfig.noticeUpgrades")(function* <E, R>(
  cwd: string,
  show: (upgrades: ReturnType<typeof listConfigUpgrades>) => Effect.Effect<void, E, R>,
) {
  const registered = yield* registeredConfigUpgrades;
  if (registered.length === 0) return;
  const root = yield* mutationRoot(cwd);
  const states = yield* readConfigUpgradeStates(root);
  if (registered.every(({ id }) => states[id] !== undefined)) return;
  // The start that just ran already reported this Landofile's warnings.
  const { value } = yield* withReadOnlyLandofile(captureCommandWarnings(loadLandofile(root)));
  const unseen = listConfigUpgrades(value.document, registered, states).filter(
    ({ id }) => states[id] === undefined,
  );
  if (unseen.length === 0) return;
  yield* show(unseen);
  yield* markConfigUpgradesShown(
    root,
    unseen.map(({ id }) => id),
  );
});
