const PREVIEWED_COMMANDS: ReadonlySet<string> = new Set(["app:start", "app:restart", "app:rebuild"]);

/**
 * Whether an invocation only previews a lifecycle command. It then asks for and saves no approval, and
 * publishes no command event, because a subscriber would take it for the command itself.
 */
export const isLifecyclePreview = (commandId: string, flags: Readonly<Record<string, unknown>>): boolean =>
  PREVIEWED_COMMANDS.has(commandId) && flags["dry-run"] === true;
