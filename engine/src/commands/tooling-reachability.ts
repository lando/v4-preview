import type { CommandNamespace, CommandOwner, TokenOwnership } from "./ownership.ts";
import { reservedToolingNameOwner } from "./reserved-tokens.ts";

/**
 * Why a tooling task does not answer to one of its spellings:
 * - `built-in-command-id`: a built-in owns the task's `app:<name>` id; nothing reaches the task.
 * - `built-in-alias`: an active built-in top-level alias takes the bare name.
 * - `built-in-command-name`: the bare name is a built-in canonical id, such as `apps:list`.
 * - `reserved-token`: the bare name is `help` or a flag spelling, which the dispatcher reads itself.
 * - `namespace-head`: the bare name is a Lando namespace or help topic, or spells another task's id.
 * - `plugin-command-id`: an installed plugin's command id equals the bare name.
 * - `custom-alias`: the app's `commandAliases.custom` binds the bare name to another command.
 */
export type ToolingShadowReason =
  | "built-in-command-id"
  | "built-in-alias"
  | "built-in-command-name"
  | "reserved-token"
  | "namespace-head"
  | "plugin-command-id"
  | "custom-alias";

export interface ToolingShadow {
  readonly reason: ToolingShadowReason;
  /** The spelling the task loses: its `app:<name>` id or its bare name. */
  readonly token: string;
  /** The command that answers that spelling instead, when one does. */
  readonly winner: CommandOwner | undefined;
  /** Spellings that still reach the task; empty when none does. */
  readonly reachable: ReadonlyArray<string>;
}

const bareShadow = (
  name: string,
  ownership: TokenOwnership,
): Pick<ToolingShadow, "reason" | "winner"> | undefined => {
  switch (ownership.kind) {
    case "command": {
      const { owner, spelling } = ownership;
      if (owner.id === `app:${name}`) return undefined;
      switch (spelling) {
        case "custom":
          return { reason: "custom-alias", winner: owner };
        case "flag":
          return { reason: "reserved-token", winner: owner };
        // A reserved built-in name is a tooling error, not a shadow.
        case "reserved":
          return undefined;
        case "canonical":
        case "alias":
        case "fixed":
        case "name":
          break;
        default:
          return spelling satisfies never;
      }
      switch (owner.source) {
        case "built-in":
          return {
            reason: spelling === "canonical" ? "built-in-command-name" : "built-in-alias",
            winner: owner,
          };
        case "plugin":
          // Plugin aliases yield to every task name, so only a plugin's canonical id can take one.
          return spelling === "canonical" ? { reason: "plugin-command-id", winner: owner } : undefined;
        case "tooling":
          // Only an `app:`-prefixed name can spell another task's id.
          return { reason: "namespace-head", winner: owner };
        default:
          return owner satisfies never;
      }
    }
    case "reserved":
      switch (ownership.reason) {
        case "help":
        case "flag":
          return { reason: "reserved-token", winner: undefined };
        case "namespace":
          return { reason: "namespace-head", winner: undefined };
        case "reserved-name":
          return undefined;
        default:
          return ownership.reason satisfies never;
      }
    case "unowned":
      return name.startsWith("app:") ? { reason: "namespace-head", winner: undefined } : undefined;
    case "alias-disabled":
      return undefined;
    default:
      return ownership satisfies never;
  }
};

/**
 * The spelling a task named `name` loses, from the namespace's verdict. Reserved tooling names are
 * errors, not shadows, and a task whose own name the app's alias policy disables is the author's choice.
 */
export const toolingShadow = (namespace: CommandNamespace, name: string): ToolingShadow | undefined => {
  if (reservedToolingNameOwner(name) !== undefined) return undefined;
  const id = `app:${name}`;
  const command = namespace.command("tooling", id);
  if (command?.shadowedBy !== undefined)
    return { reason: "built-in-command-id", token: id, winner: command.shadowedBy, reachable: [] };
  const shadow = bareShadow(name, namespace.lookup(name));
  return shadow === undefined
    ? undefined
    : { ...shadow, token: name, reachable: command?.spellings.map((spelling) => spelling.token) ?? [id] };
};
