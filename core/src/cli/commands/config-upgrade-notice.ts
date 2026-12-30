import {
  formatConfigUpgradeNotice,
  loadEvaluatedConfigUpgrades,
  markConfigUpgradeShown,
  pendingNoticeUpgrades,
} from "@lando/engine/operations/app-config-upgrade";
import { Renderer } from "@lando/sdk/services";
import { Effect, Predicate } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { commandResultFormat } from "../spec/input-coercion";
import { isUnattendedOutput } from "../unattended-run";

const isCliHost = (input: unknown): boolean =>
  Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";

/** One combined stderr notice on the first interactive user-facing `lando start`. */
export const maybePublishConfigUpgradeNotice = Effect.fnUntraced(function* (input: unknown) {
  if (!isCliHost(input)) return;
  if (yield* isUnattendedOutput(commandResultFormat(input))) return;
  const invocation = yield* CliInvocation;
  if (invocation.io.isTTY !== true) return;
  const renderer = yield* Renderer;
  const loaded = yield* loadEvaluatedConfigUpgrades(invocation.cwd);
  const pending = pendingNoticeUpgrades(loaded.evaluated, loaded.receipts);
  if (pending.length === 0) return;
  yield* renderer.message.warn(formatConfigUpgradeNotice(pending));
  yield* markConfigUpgradeShown(
    loaded.root,
    pending.map((listing) => listing.id),
  );
});
