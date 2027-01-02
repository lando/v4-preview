import { ConfigUpgradeNotFoundError, NotImplementedError } from "@lando/sdk/errors";
import {
  type ConfigUpgrade,
  type ConfigUpgradeApplyResult,
  type ConfigUpgradeCommandResult,
  type ValidationIssuePath,
  formatValidationIssuePath,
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
import { blocked, blockedHere, byHand, heldElsewhere, unwritable } from "../config-upgrade/refusal.ts";
import { registeredConfigUpgrades } from "../config-upgrade/registry.ts";
import {
  dismissConfigUpgrade,
  markConfigUpgradesShown,
  readConfigUpgradeStates,
} from "../config-upgrade/state.ts";
import { type AppConfigTarget, appConfigTarget } from "../config-write/app-config-file.ts";
import { overlaps, prepareBatchEdit } from "../config-write/batch-edit.ts";
import { persistMutation, validateWrite } from "../config-write/document.ts";
import { setAtPath, unsetAtPath } from "../config-write/dot-path.ts";
import { mutateConfig } from "../config-write/mutation.ts";
import { writeValidationErrorFromIssues } from "../config-write/write-core.ts";
import { authoredTreesEqual } from "../config-write/yaml-verify.ts";
import { loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import { withReadOnlyLandofile } from "../services/landofile-live.ts";
import { mutationRoot } from "./app-config-write.ts";
import { appConfigDocument, appConfigStore } from "./app-config-write-document.ts";
import { warnSavedConfigFindings } from "./app-config-write-findings.ts";

interface AppConfigUpgradeOptions {
  readonly cwd?: string;
  readonly id?: string;
  readonly dryRun?: boolean;
  readonly local?: boolean;
  readonly dismiss?: boolean;
}

/** Read-only, so deciding what an app needs never pins an include or repairs a file. */
const loadLandofile = (root: string) =>
  withReadOnlyLandofile(Effect.flatMap(LandofileService, (service) => loadUserLandofileAt(service, root)));

/** Whether the candidate changes only what the edits name. An anchor can carry an edit to other services. */
const changesOnly = (
  edits: readonly NeededEdit[],
  tree: unknown,
  candidate: { readonly tree: unknown; readonly targets: readonly ValidationIssuePath[] },
) =>
  authoredTreesEqual(
    edits.reduce((current, { op, value }, index) => {
      const at = candidate.targets[index] ?? [];
      return op === "unset" ? unsetAtPath(current, at).next : setAtPath(current, at, value);
    }, tree),
    candidate.tree,
  );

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
  // Checked before the file is read: one Lando cannot edit must not get the steps for another file's value.
  const needed = Effect.gen(function* () {
    const landofile = yield* loadLandofile(root);
    const edits = neededEdits(landofile.document, upgrade);
    const [first, ...others] = edits.filter((edit) => heldElsewhere(target, landofile, edit));
    return first === undefined ? edits : yield* blocked(upgrade.id, target, landofile, [first, ...others]);
  });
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
        refuse: (cause) => unwritable(file, edits, cause),
      });
      if (!changesOnly(edits, tree, candidate))
        return yield* unwritable(file, edits, {
          reason: "anchor-or-alias",
          // The first change no edit names, when it is not a parent of one.
          path: candidate.paths.find((path) => !candidate.targets.some((at) => overlaps(at, path))) ?? [],
        });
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
      if (first !== undefined) return yield* blocked(upgrade.id, target, landofile, [first, ...others]);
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
  return yield* applyConfigUpgrade(target, upgrade, options.dryRun === true).pipe(
    Effect.catchTag("ConfigUpgradeBlockedError", (error) => {
      const other = appConfigTarget(root, target.local ? "canonical" : "local");
      if (error.source !== other.file) return Effect.fail(error);
      // Only a dry run knows whether that file can take the change: a `!reset` there cannot be edited.
      return Effect.flatMap(
        Effect.isSuccess(captureCommandWarnings(applyConfigUpgrade(other, upgrade, true))),
        (works) => Effect.fail(works ? blockedHere(error, other) : error),
      );
    }),
  );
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
  const { value } = yield* captureCommandWarnings(loadLandofile(root));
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
