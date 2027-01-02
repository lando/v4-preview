import { shellArg } from "@lando/paths/shell-quote";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import type { TargetFailure } from "./state.ts";

const requestGuidance = {
  "unknown-request": [
    "The request is not recorded.",
    "Check workspace status using the original request ID.",
  ],
  "intent-changed": [
    "This request ID was used for a different intent.",
    "Resume the original request unchanged, or submit a new request.",
  ],
  "name-in-use": [
    "The workspace name is already in use.",
    "Choose a different name or resume the existing create request.",
  ],
  stale: [
    "A newer request advanced the workspace generation.",
    "Run workspace:status, then submit a new request. Do not resume this one.",
  ],
  "invalid-state": [
    "This operation is not permitted in the current workspace state.",
    "Run workspace:status. Resume an unfinished removal with workspace:remove --request using its original request ID. Otherwise, resume the checkpoint, run workspace:start to finish a partial workspace that has a checkout, or run workspace:stop.",
  ],
  removed: [
    "The workspace was removed.",
    "Create a new workspace with a new workspace ID if you need another checkout.",
  ],
} as const;

const busyAction = "End the active use or wait for the other operation";
const inProgressAction = "Wait for it to finish";
const bindingAction = "Check the machine binding and host offer.";

const admissionGuidance = {
  "over-budget": [
    "The workspace claim exceeds the remaining budget.",
    "Stop a workspace you don't need with `lando workspace:stop <name>` (`lando workspace:list` shows them), or create this one with a smaller --cpus and --memory.",
  ],
  "host-pressure": [
    "The target does not have enough available memory for this claim.",
    "Free memory, stop a workspace you don't need with `lando workspace:stop <name>` (`lando workspace:list` shows them), or create a smaller one with --memory.",
  ],
  "budget-unknown": [
    "The target cannot determine its workspace budget.",
    "Set an explicit budget on the target with workspace:budget.",
  ],
  quota: [
    "The offer has no remaining workspace slots.",
    "Remove an unused workspace or ask the host to increase the offer quota.",
  ],
  "no-candidate": [
    "No candidate machine can admit the workspace.",
    "Check each machine's budget, headroom, and offer quota.",
  ],
  "wait-expired": [
    "The workspace did not fit before the wait expired.",
    "Free capacity or try a new request later.",
  ],
  busy: [
    "Another operation or active use holds the workspace.",
    `${busyAction}, then run workspace:status before choosing the next action.`,
  ],
  "in-progress": [
    "The target is still executing this request.",
    `${inProgressAction}, then run workspace:status on the same target to see which actions are available.`,
  ],
} as const;

const startGuidance = {
  "start-failed": [
    "The workspace did not start.",
    "Check workspace status and the app's startup diagnostics before choosing the next action.",
  ],
  "agent-not-permitted": [
    "The selected workspace services include a sandbox not authorized for this operation.",
    "Choose an authorized sandbox or have the target host review the offer's agent permission.",
  ],
} as const;

const removalGuidance = {
  "not-host": [
    "This removal option is only available on the hosting machine.",
    "Run workspace:remove with this option on the host.",
  ],
  "not-stopped": [
    "The workspace app is not stopped with file sync drained.",
    "Run workspace:stop before removing the workspace.",
  ],
  "main-checkout": [
    "The target is the project's own checkout, not a workspace.",
    "Check workspace status on the host. Do not remove this checkout.",
  ],
  dirty: [
    "The workspace has uncommitted changes or an unfinished Git operation.",
    "Commit or export the changes before trying to remove the workspace.",
  ],
  untracked: [
    "The workspace contains untracked or changed managed files.",
    "Preserve or remove these files before trying to remove the workspace.",
  ],
  ignored: [
    "Ignored files would be deleted.",
    "Preserve them or confirm their removal with --include-ignored on the host.",
  ],
  unmerged: [
    "Not all workspace commits are preserved elsewhere.",
    "Run workspace:fetch, or save the workspace's own branches and commits to a branch in the project, before trying again.",
  ],
  submodule: [
    "Submodule content or metadata cannot be safely removed.",
    "Inspect and preserve the submodule work on the host before trying again.",
  ],
  "linked-worktree": [
    "Other Git worktrees use the workspace's repository.",
    "Commit their work to a branch, then remove them with `git worktree remove` on the host.",
  ],
  "not-deletable": [
    "The workspace has folders of another user, or another file system mounted in it.",
    "Change their owner, or unmount them, on the host before trying to remove the workspace.",
  ],
  changed: [
    "The workspace changed after inspection.",
    "Stop concurrent writers, run workspace:status, and start a fresh guarded removal.",
  ],
  replaced: [
    "The folder at the workspace's path is not the one Lando created, or its record was changed.",
    "Move that folder away on the host before trying to remove the workspace.",
  ],
  recreated: [
    "The app has containers or volumes again after the removal deleted them.",
    "Run `lando destroy` in the workspace folder on the host before trying to remove the workspace.",
  ],
} as const;

/** An unfinished removal can only be resumed, so advice to stop, remove again, or add a flag can't be followed. */
const unfinishedRemovalAction = (reason: keyof typeof removalGuidance, remediation: string) => {
  switch (reason) {
    case "not-stopped":
    case "changed":
      return undefined;
    case "ignored":
      return "Preserve them outside the workspace folder, or confirm their removal with --include-ignored.";
    default:
      return remediation;
  }
};

const removalProof =
  "The target must verify again that the app is stopped, file sync has drained, and the removal guards pass. " +
  "It continues an interrupted deletion step only if it proves that nothing of it still runs. " +
  "It does not repeat steps proven complete.";

const statusCommand = (receipt: WorkspaceReceipt) =>
  `lando workspace:status ${shellArg(receipt.workspace?.name ?? receipt.workspaceId)}`;

export const remediationForReceipt = (
  receipt: WorkspaceReceipt | undefined,
  fallback: string,
  detail?: string,
) => {
  const prefix = detail === undefined ? "" : `${detail} `;
  if (
    receipt?.next.length === 1 &&
    receipt.next[0]?.kind === "inspect" &&
    (receipt.delivery === "unknown" || (receipt.delivery === "unfinished" && receipt.method !== "remove"))
  ) {
    if (receipt.machine?.alias === "local")
      return `${prefix}Run \`${statusCommand(receipt)}\` and use only the actions it offers.`;
    return `${prefix}Run workspace:status on the same target and use only the actions it offers.`;
  }
  if (receipt?.method !== "remove" || receipt.delivery !== "unfinished") return fallback;
  const recovery = receipt.next.some(({ kind }) => kind === "resume")
    ? "If status still offers resume, use it only for the original removal request."
    : "This receipt does not offer a resume. Only an authorized origin can continue the original removal request.";
  return `${prefix}Run workspace:status on the same target. ${recovery} ${removalProof}`;
};

export const uncertainRemediation = (value: WorkspaceReceipt) => {
  const local = value.machine?.alias === "local";
  const subject = shellArg(value.workspace?.name ?? value.workspaceId);
  if (local && value.delivery === "unfinished" && (value.method === "stop" || value.method === "remove"))
    return `Run \`lando workspace:${value.method} ${subject}\` again to finish ${value.method === "stop" ? "stopping" : "removing"} it.`;
  const finish = value.next.some(({ kind, id }) => kind === "supersede" && id === "apps:workspace:start");
  if (finish && value.workspace !== undefined)
    return local
      ? `Run \`lando workspace:start ${value.workspace.name}\` to finish it.`
      : `Run \`lando workspace:start ${value.workspace.name}\` to finish the partial workspace. Do not run this request on another machine.`;
  if (local) return `Run \`${statusCommand(value)}\`, then use only the commands it offers.`;
  const warning = "Do not run this request on another machine.";
  return remediationForReceipt(
    value,
    `Run workspace:status and use only the actions it offers. ${warning}`,
    warning,
  );
};

export const unavailableRemediation = (value?: WorkspaceReceipt) =>
  remediationForReceipt(
    value,
    "Use a Lando installation that provides the requested workspace operation.",
    "Restore the required workspace capability on the hosting installation.",
  );

export const localApprovalMessage = "The workspace needs your approval before it can start.";

const approvalGuidance = (receipt?: WorkspaceReceipt): readonly [string, string] => {
  const subject = receipt?.workspace?.name ?? receipt?.workspaceId ?? "<name>";
  if (receipt?.machine?.alias === "local")
    return [localApprovalMessage, `Run \`lando workspace:start ${subject}\` in a terminal.`];
  return [
    "The workspace still needs host approval.",
    `Run \`lando workspace:start ${subject}\` in a terminal on the hosting installation.`,
  ];
};

const sourceGuidance = (
  reason: Extract<TargetFailure, { tag: "source" }>["reason"],
  receipt?: WorkspaceReceipt,
): readonly [string, string] => {
  const unverified = "The target could not verify the workspace source.";
  switch (reason) {
    case "commit-missing":
      return [unverified, "Allow object transfer or choose a commit present on the target."];
    case "incomplete-history":
      return [
        unverified,
        "The project is a shallow or partial clone. On the target, run `git fetch --unshallow` if it is shallow, or `git fetch --refetch --no-filter` (Git 2.36 or later) if it is partial. Then create the workspace again.",
      ];
    case "app-plugins":
      return [
        "The commit or the workspace folder contains .lando/plugins, which a workspace does not allow.",
        "Remove .lando/plugins from the commit or workspace folder, then run the command again.",
      ];
    case "not-an-app":
      return [
        unverified,
        receipt?.delivery === "unfinished"
          ? `Fix the reported problem, then run \`lando workspace:create --request ${receipt.requestId}\`.`
          : "Fix the project's Landofile, then create the workspace again.",
      ];
    default:
      return [unverified, "Check the pinned commit and repository on the target before trying again."];
  }
};

const failureGuidance = (failure: TargetFailure, receipt?: WorkspaceReceipt): readonly [string, string] => {
  switch (failure.tag) {
    case "owner":
      if (failure.owner === "HostApprovalRequiredError" && failure.reason === "approval-required")
        return approvalGuidance(receipt);
      return [
        "The workspace owner reported a failure.",
        "Check workspace status and inspect the app on the hosting installation before trying again.",
      ];
    case "request":
      if (
        failure.reason === "invalid-state" &&
        receipt?.method === "start" &&
        receipt.workspace?.state === "stopped" &&
        receipt.workspace.branch === undefined
      ) {
        return [
          "This workspace has no checkout to start.",
          receipt.machine?.alias === "local"
            ? "Create another workspace with a different name."
            : "Remove the workspace with workspace:remove, then use workspace:create to make a new checkout.",
        ];
      }
      if (failure.reason === "name-in-use" && receipt?.delivery === "unfinished") {
        return [
          "Another folder or a link is at the workspace's path.",
          `Move that folder or link away on the host, then run \`lando workspace:create --request ${receipt.requestId}\`.`,
        ];
      }
      if (
        receipt?.machine?.alias === "local" &&
        (failure.reason === "stale" || failure.reason === "invalid-state")
      ) {
        return [
          requestGuidance[failure.reason][0],
          failure.reason === "stale"
            ? `Run \`${statusCommand(receipt)}\`, then make a new request instead of retrying this one.`
            : `Run \`${statusCommand(receipt)}\` and use only the commands it offers.`,
        ];
      }
      return requestGuidance[failure.reason];
    case "admission":
      if (receipt?.machine?.alias === "local") {
        if (failure.reason === "in-progress")
          return [
            "Lando is still working on this request.",
            `${inProgressAction}, then run \`${statusCommand(receipt)}\` to check the workspace.`,
          ];
        if (failure.reason === "busy")
          return [
            admissionGuidance.busy[0],
            `${busyAction}, then run \`${statusCommand(receipt)}\` to check the workspace.`,
          ];
      }
      if (failure.reason === "budget-unknown" && receipt?.machine?.alias === "local")
        return [
          admissionGuidance["budget-unknown"][0],
          "Check that the host reports its CPU count and has at least 512MiB of physical memory, or set a budget with `lando workspace:budget --cpus <n> --memory <size>`, then retry.",
        ];
      if (receipt?.machine?.alias === "local" && receipt.method === "start") {
        if (failure.reason === "over-budget")
          return [
            admissionGuidance["over-budget"][0],
            "Run `lando workspace:list` to find an idle workspace to stop, then try starting again.",
          ];
        if (failure.reason === "host-pressure")
          return [
            "This host does not have enough available memory for this workspace.",
            "Free host memory, or run `lando workspace:list` to find an idle workspace to stop.",
          ];
      }
      return admissionGuidance[failure.reason];
    case "start":
      if (receipt?.machine?.alias === "local" && failure.reason === "start-failed")
        return [
          startGuidance["start-failed"][0],
          `Run \`${statusCommand(receipt)}\` and check the app's startup diagnostics.`,
        ];
      return failure.reason === "approval-required"
        ? approvalGuidance(receipt)
        : startGuidance[failure.reason];
    case "remove":
      if (receipt?.workspace?.state === "partial") {
        if (failure.reason === "unmerged")
          return [
            removalGuidance.unmerged[0],
            "Preserve the workspace commits in another ref on the host before removing the checkout.",
          ];
        if (failure.reason === "dirty")
          return [
            removalGuidance.dirty[0],
            "Preserve the tracked changes outside the checkout before trying to remove the workspace.",
          ];
      }
      return removalGuidance[failure.reason];
    case "machine":
      return [
        "The target machine rejected this workspace request.",
        `${bindingAction} For an existing workspace, run workspace:status to see which actions are available.`,
      ];
    case "source":
      return sourceGuidance(failure.reason, receipt);
    case "not-found":
      return [
        "No workspace with this ID was found.",
        "List the workspaces on this installation and check the workspace ID.",
      ];
    default:
      return failure satisfies never;
  }
};

export const guidance = (
  failure: TargetFailure,
  receipt?: WorkspaceReceipt,
  fallback?: string,
): readonly [string, string] => {
  const [message, remediation] = failureGuidance(failure, receipt);
  const detail =
    failure.tag === "machine"
      ? bindingAction
      : failure.tag === "admission" && failure.reason === "busy"
        ? `${busyAction}.`
        : failure.tag === "admission" && failure.reason === "in-progress"
          ? `${inProgressAction}.`
          : failure.tag === "remove"
            ? unfinishedRemovalAction(failure.reason, remediation)
            : undefined;
  return [message, remediationForReceipt(receipt, fallback ?? remediation, detail)];
};
