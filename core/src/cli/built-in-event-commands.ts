import type { BuiltInEventCommands, EventCommandRefusal } from "@lando/engine/commands/event-command-policy";
import { BUILT_IN_COMMAND_META, type BuiltInCommandMeta } from "./built-in-command-meta";
import { confirmationFacts } from "./destructive-policy";
import { isLifecyclePreview } from "./lifecycle-preview";
import { embeddingExemptErrorForMeta } from "./spec/command-spec";

export const eventPreviewsOf =
  (builtIns: readonly { readonly id: string }[]) =>
  (command: string, flags: Readonly<Record<string, unknown>>) =>
    isLifecyclePreview(command, flags) && builtIns.some(({ id }) => id === command);

/** Which of these built-ins an event step cannot run, and which it has to approve. */
export const eventCommandsOf = (metas: readonly BuiltInCommandMeta[]): BuiltInEventCommands => {
  const refused = new Map<string, EventCommandRefusal>();
  const asks = new Set<string>();
  for (const meta of metas) {
    const { id, destructive } = meta;
    if (meta.unavailable !== undefined || meta.embeddingExempt !== undefined) {
      refused.set(id, embeddingExemptErrorForMeta(meta));
    } else if (meta.bootstrap === "scratch") {
      refused.set(id, {
        message: `A Landofile event step cannot run ${id} because it requires the scratch runtime.`,
        remediation: `Remove this event step and run \`lando ${id}\` directly.`,
        rejectDuringPlanning: true,
      });
    } else if (id.startsWith("apps:workspace:")) {
      refused.set(id, {
        message: "A Landofile event step cannot run a workspace command.",
        remediation: "Remove this event step. Run workspace commands yourself, from the project folder.",
      });
    } else if (id === "app:worktree:create" || id === "app:worktree:destroy") {
      // Create can derive a sibling path and destroy can resolve a name through Git's worktree list.
      // Neither is a folder flag that approval can replace with the physical path it checked.
      refused.set(id, {
        message: `Project approval can't guarantee which checkout ${id} will change.`,
        remediation: `Remove this event step. Run \`lando ${id} <name>\` directly from the app directory.`,
      });
    }
    if (destructive !== undefined && confirmationFacts(destructive).asks === "always") asks.add(id);
  }
  return { refused, asks, isPreview: eventPreviewsOf(metas) };
};

export const BUILT_IN_EVENT_COMMANDS: BuiltInEventCommands = eventCommandsOf(BUILT_IN_COMMAND_META);
