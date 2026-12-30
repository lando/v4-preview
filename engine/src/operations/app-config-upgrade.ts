import {
  ConfigUpgradeConflictError,
  ConfigUpgradeNotFoundError,
  ConfigUpgradeWriteDeniedError,
} from "@lando/sdk/errors";
import type {
  ConfigUpgradeApplyResult,
  ConfigUpgradeDismissResult,
  ConfigUpgradeListResult,
} from "@lando/sdk/schema";
import { LandofileService } from "@lando/sdk/services";
import { Effect } from "effect";
import { applyConfigUpgradeEdits } from "../config-upgrade/apply.ts";
import { type EvaluatedUpgrade, evaluateConfigUpgrades } from "../config-upgrade/evaluate.ts";
import { registeredConfigUpgrades } from "../config-upgrade/registry.ts";
import { dismissConfigUpgrade, readConfigUpgradeReceipts } from "../config-upgrade/state.ts";
import { loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { findDiscoveredLandofilePath } from "../services/landofile-live.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";

export interface AppConfigUpgradeOptions {
  readonly cwd?: string;
  readonly id?: string;
  readonly dryRun?: boolean;
  readonly local?: boolean;
  readonly dismiss?: boolean;
  readonly allowWrite?: boolean;
}

const resolveRoot = (cwd?: string) =>
  findDiscoveredLandofilePath(cwd).pipe(Effect.flatMap(({ appRoot }) => canonicalAppRoot(appRoot)));

export const loadEvaluatedConfigUpgrades = Effect.fn("ConfigUpgrade.evaluate")(function* (cwd?: string) {
  const root = yield* resolveRoot(cwd);
  const service = yield* LandofileService;
  const loaded = yield* loadUserLandofileAt(service, root);
  const entries = yield* registeredConfigUpgrades();
  const receipts = yield* readConfigUpgradeReceipts(root);
  return {
    root,
    landofile: loaded.document,
    entries,
    receipts,
    evaluated: evaluateConfigUpgrades(loaded.document, entries, receipts),
  };
});

const listResult = (evaluated: ReadonlyArray<EvaluatedUpgrade>): ConfigUpgradeListResult => ({
  upgrades: evaluated.map(({ listing }) => listing),
});

const notFound = (id: string) =>
  new ConfigUpgradeNotFoundError({
    message: `No config upgrade named ${id} is registered.`,
    id,
    remediation: "Run `lando app:config:upgrade` to list recommended upgrades.",
  });

export const appConfigUpgrade = Effect.fn("AppConfig.upgrade")(function* (options: AppConfigUpgradeOptions) {
  const writes = options.dismiss === true || options.id !== undefined;
  if (writes && options.allowWrite !== true) {
    return yield* Effect.fail(
      new ConfigUpgradeWriteDeniedError({
        message: "Applying or dismissing a config upgrade is only available from the Lando CLI.",
        ...(options.id === undefined ? {} : { id: options.id }),
        remediation: "Run `lando app:config:upgrade` on the host CLI to list, apply, or dismiss upgrades.",
      }),
    );
  }
  const loaded = yield* loadEvaluatedConfigUpgrades(options.cwd);
  if (options.id === undefined) return listResult(loaded.evaluated);
  const upgrade = loaded.entries.find((entry) => entry.id === options.id);
  if (upgrade === undefined) return yield* Effect.fail(notFound(options.id));
  if (options.dismiss === true) {
    yield* dismissConfigUpgrade(loaded.root, options.id);
    const result: ConfigUpgradeDismissResult = { id: options.id, dismissed: true };
    return result;
  }
  const evaluated = loaded.evaluated.find(({ listing }) => listing.id === options.id);
  if (evaluated?.listing.status === "conflicting") {
    const rivals = loaded.evaluated
      .filter(
        (other) =>
          other.listing.id !== options.id &&
          other.listing.status === "conflicting" &&
          other.listing.services.some((service) => evaluated.listing.services.includes(service)),
      )
      .map(({ listing }) => listing.id);
    return yield* Effect.fail(
      new ConfigUpgradeConflictError({
        message: `Config upgrade ${options.id} conflicts with another recommended change at the same path.`,
        id: options.id,
        path: upgrade.changes[0]?.path ?? "",
        services: evaluated.listing.services,
        rivals,
        remediation: `Resolve the overlapping Landofile keys, or apply a non-conflicting upgrade. Conflicting ids: ${[options.id, ...rivals].join(", ")}.`,
      }),
    );
  }
  const services = evaluated?.listing.services ?? [];
  const applied = yield* applyConfigUpgradeEdits({
    root: loaded.root,
    upgrade,
    services,
    dryRun: options.dryRun === true,
    local: options.local === true,
    landofile: loaded.landofile,
  });
  const result: ConfigUpgradeApplyResult = {
    id: options.id,
    changed: applied.changed,
    dryRun: applied.dryRun,
    rebuild: upgrade.rebuild,
    file: applied.file,
    services,
    ...(applied.snippet.length > 0 && !applied.changed ? { snippet: applied.snippet } : {}),
  };
  return result;
});

export { pendingNoticeUpgrades } from "../config-upgrade/evaluate.ts";
export { formatConfigUpgradeNotice } from "../config-upgrade/notice.ts";
export { markConfigUpgradeShown } from "../config-upgrade/state.ts";
