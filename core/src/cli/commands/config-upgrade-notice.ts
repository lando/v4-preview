import { noticeConfigUpgrades } from "@lando/engine/operations/app-config-upgrade";
import { Renderer } from "@lando/sdk/services";
import { Effect, Predicate } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { commandResultFormat } from "../spec/input-coercion";
import { isUnattendedOutput } from "../unattended-run";
import { preserveOperationResult } from "./optional-event-publish";

/** Tell someone at a terminal, once per upgrade, what plugins recommend. It never fails the start before it. */
export const noticePendingConfigUpgrades = (input: unknown) =>
  Effect.gen(function* () {
    if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli") return;
    const { cwd, io } = yield* CliInvocation;
    if (io.isTTY !== true || (yield* isUnattendedOutput(commandResultFormat(input)))) return;
    const renderer = yield* Renderer;
    yield* noticeConfigUpgrades(cwd, (upgrades) =>
      renderer.message.info(
        [
          "Plugins recommend these Landofile changes:",
          ...upgrades.flatMap(({ id, reason, command }) => [
            `- ${id}: ${reason}`,
            `  Run \`${command}\` to apply it, or add \`--dismiss\` to dismiss it.`,
          ]),
        ].join("\n"),
      ),
    );
  }).pipe(preserveOperationResult);
