const PREVIEWED_COMMANDS: ReadonlySet<string> = new Set([
  "app:start",
  "app:restart",
  "app:rebuild",
  "app:destroy",
  "app:worktree:destroy",
  "apps:workspace:create",
]);

/** Whether `--dry-run` on this command is Lando's own preview. */
export const hasLifecyclePreview = (commandId: string): boolean => PREVIEWED_COMMANDS.has(commandId);

/**
 * Whether an invocation only previews a lifecycle command. It then asks for and saves no approval, and
 * publishes no command event, because a subscriber would take it for the command itself.
 */
export const isLifecyclePreview = (commandId: string, flags: Readonly<Record<string, unknown>>): boolean =>
  hasLifecyclePreview(commandId) && flags["dry-run"] === true;
