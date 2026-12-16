import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, Renderer } from "@lando/sdk/services";
import { Context, Effect, Option } from "effect";
import type { makeHostApprovalStore } from "./store.ts";

type ApprovalStore = Effect.Success<ReturnType<typeof makeHostApprovalStore>>;

interface ProjectApprovalRequest<E> {
  readonly canonicalRoot: string;
  readonly scope: string;
  readonly digest: string;
  readonly items: HostApprovalRequiredError["items"];
  readonly verifyUnchanged: Effect.Effect<void, E>;
}

export type DecideProjectApproval = (
  request: Pick<HostApprovalRequiredError, "items" | "appRoot">,
) => Effect.Effect<boolean>;

/** One interactive approval attempt per native invocation, shared across bootstrap phases. */
export const ReserveProjectApprovalPrompt = Context.Reference<(() => boolean) | undefined>(
  "@lando/engine/ReserveProjectApprovalPrompt",
  { defaultValue: () => undefined },
);

/** No terminal or a cancelled prompt leaves the current content unapproved. */
export const confirmProjectHostApproval: DecideProjectApproval = ({ appRoot, items }) =>
  Effect.gen(function* () {
    const renderer = yield* Effect.serviceOption(Renderer);
    const interaction = yield* Effect.serviceOption(InteractionService);
    if (Option.isNone(interaction) || (Option.isSome(renderer) && renderer.value.id === "json")) return false;
    if (!(yield* interaction.value.isInteractive)) return false;
    const reserve = yield* ReserveProjectApprovalPrompt;
    if (reserve?.() === false) return false;
    const message = [
      `Allow host access for ${escapeDiagnosticText(appRoot)}?`,
      ...items.map(
        ({ kind, file, path }) =>
          `  ${escapeDiagnosticText(kind)} — ${escapeDiagnosticText(file)}${path.length === 0 ? "" : `#${escapeDiagnosticText(path.join("."))}`}`,
      ),
    ].join("\n");
    return yield* interaction.value
      .confirm({ message, default: false })
      .pipe(Effect.orElseSucceed(() => false));
  }).pipe(Effect.scoped);

/** Require consent for the exact covered snapshot before handing it to the next stage. */
export const requireProjectApproval = Effect.fnUntraced(function* <E>(
  store: ApprovalStore,
  request: ProjectApprovalRequest<E>,
  decide?: DecideProjectApproval,
) {
  const { canonicalRoot, scope, digest, items, verifyUnchanged } = request;
  const record = { canonicalRoot, scope, digest };
  if (yield* store.has(record)) {
    yield* verifyUnchanged;
    return;
  }
  if (decide === undefined || !(yield* decide({ appRoot: canonicalRoot, items }))) {
    return yield* new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items,
      message: "This project needs approval before its configuration can use the host.",
      remediation:
        "Review the listed items, then run `lando app:trust` or explicitly pass `--trust-project`.",
    });
  }
  yield* verifyUnchanged;
  yield* store.approve(record);
  yield* verifyUnchanged;
});
