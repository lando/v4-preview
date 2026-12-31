import type { DestroyPlan } from "@lando/engine/operations/destroy-preview";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { DestroyPreview } from "@lando/sdk/schema";
import type { DiagnosticReport, RedactComponent } from "../diagnostic-report";

const consequences = ({ target, providerId, actions }: DestroyPlan) => {
  const removed = [
    "containers, networks and routes, including container writable layers and unused anonymous volumes",
  ];
  const kept = target.kind === "app" ? ["host project files"] : [];
  const data = actions.dataVolumes === "remove" ? removed : kept;
  data.push("app and service data volumes (including databases)");
  if (actions.retainedFileSyncCopies !== undefined) data.push("retained file-sync copies, if present");
  if (actions.snapshots === "remove")
    removed.push("saved snapshots, checkpoints and leftover snapshot files, including SQLite recovery files");
  else kept.push("saved snapshots and checkpoints");
  if (actions.cacheVolumes === "remove-unused")
    removed.push("unused shared cache volumes and this app's unused built images");
  else kept.push("shared cache volumes and reusable built images");
  if (target.kind === "missing" && providerId === undefined)
    removed.push("shell history, app caches, worker logs, and any unfinished config update");
  if (target.kind === "worktree") {
    kept.push("Git branches");
    if (target.checkout === "keep") kept.push("the Git checkout");
    else if (target.checkout === "force-remove")
      removed.push("the Git checkout even if unmerged, discarding uncommitted and ignored files");
    else removed.push("the clean, merged Git checkout");
  }

  const lines = [
    `Delete: ${removed.join("; ")}.`,
    `Keep: ${kept.join("; ") || "no data, snapshots, or caches explicitly retained"}.`,
  ];
  if (target.kind === "missing") lines.push("File-sync copies may be the only copy of your project files.");
  if (actions.snapshots === "remove" && providerId !== undefined)
    lines.push("Purge includes this folder's snapshots and checkpoints on other providers.");
  if (actions.dataVolumes === "remove") {
    const instead =
      target.kind === "worktree"
        ? "omit --volumes and --purge"
        : "rerun with --keep-data and without --volumes or --purge";
    lines.push(`Databases stored in these volumes will be lost. To keep named data volumes, ${instead}.`);
  }
  return { lines, steps: removed.map((item) => `Delete ${item}.`) };
};

type ConfirmationApp = { readonly root: string; readonly name?: string | undefined };

const subject = ({ target, providerId }: DestroyPlan, show: RedactComponent, app?: ConfirmationApp) => {
  const provider = providerId === undefined ? "" : ` on provider ${show(providerId)}`;
  switch (target.kind) {
    case "app":
      if (app === undefined) return `this app${provider}`;
      return `the app at ${show(app.root)}${app.name?.trim() ? ` (project name ${show(app.name)})` : ""}${provider}`;
    case "missing":
      return `the app left by ${show(target.path)}${provider}`;
    case "worktree":
      return `the worktree app at ${show(target.path)} (${show(target.branch ?? target.head)})`;
    default:
      return target satisfies never;
  }
};

export const destroyQuestion = (plan: DestroyPlan, app?: ConfirmationApp) => {
  const { lines, steps } = consequences(plan);
  const action = `Destroy ${subject(plan, escapeDiagnosticText, app)}`;
  return {
    message: [...lines, `${action}?`].join("\n"),
    steps: app === undefined ? steps : [`${action}.`, ...steps],
  };
};

export const renderDestroyPreview = (preview: DestroyPreview): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) => {
    const show = (value: string) => escapeDiagnosticText(redact(value));
    const names = (values: readonly string[]) => values.map(show).join(", ") || "none";
    const { target, inventory, root } = preview;
    const lines = [
      `Dry run: destroy ${subject(preview, show)}${target.kind === "app" ? ` at ${show(root)}` : ""}.`,
      ...consequences(preview).lines,
      `Saved snapshots: ${inventory.snapshots} (including checkpoint members); checkpoints: ${inventory.checkpoints}.`,
    ];
    for (const { providerId, recorded, runtime } of inventory.providers) {
      const id = show(providerId);
      if (recorded === "unknown") lines.push(`${id}: applied plans unknown.`);
      else if (recorded.length === 0) lines.push(`${id}: no recorded plan.`);
      else
        for (const plan of recorded)
          lines.push(
            `${id} recorded for ${show(plan.app)}: services: ${names(plan.services)}; routes: ${names(plan.routes)}; data stores: ${names(plan.dataStores)}; cache stores: ${names(plan.cacheStores)}.`,
          );
      lines.push(
        runtime.state === "observed"
          ? `${id} observed: containers: ${names(runtime.containers)}; data volumes: ${names(runtime.dataVolumes)}; app cache volumes: ${names(runtime.appCacheVolumes)}.`
          : `${id} runtime ${runtime.state}: containers and volumes unknown.`,
      );
    }
    lines.push("Only the real run checks ownership, resources in use, file sync and lifecycle hooks.");
    if (preview.deferredChecks.includes("shared-caches-and-images"))
      lines.push("Which shared caches and built images are unused is not yet known.");
    if (preview.deferredChecks.includes("git-recheck"))
      lines.push("Git checks passed for now. Lando checks again before teardown and removal.");
    if (target.kind === "worktree" && target.checkout === "remove")
      lines.push("Applicable init or teardown hooks can still prevent checkout removal.");
    return `${lines.join("\n")}\n`;
  },
});
