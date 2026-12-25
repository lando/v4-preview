/** A provider and the app roots its own records hold. */
export interface DestroyCommandOwnership {
  readonly providerId: string;
  readonly roots: ReadonlyArray<string>;
}

/** Every `lando destroy` command a message prints. */
export const printedDestroyCommands = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/`lando destroy[^`]*`/gu)].map((match) => match[0]);

/**
 * Checks the destroy commands a refusal or report prints against the records that justify them.
 *
 * A command may only name a root that the same provider recorded: a `docker` destroy on a podman
 * app's folder would reach a live app this message never judged. Commands that each need to run
 * are steps, never alternatives joined by "or"/"and", which reads as one action.
 */
export const assertDestroyCommandsPairProviders = (
  text: string,
  ownership: ReadonlyArray<DestroyCommandOwnership>,
): void => {
  for (const command of printedDestroyCommands(text)) {
    const provider = /--provider=(\S+)/u.exec(command)?.[1];
    const root = /--root (\S+)/u.exec(command)?.[1];
    if (provider === undefined || root === undefined) continue;
    const held = ownership.filter((entry) => entry.providerId === provider).flatMap((entry) => entry.roots);
    if (!held.includes(root))
      throw new Error(
        `Destroy command ${command} names ${root}, which provider ${provider} does not record. Records: ${JSON.stringify(ownership)}`,
      );
  }
  const joined = /`lando destroy[^`]*`\s*(?:or|and)\s+`lando destroy/iu.exec(text);
  if (joined !== null)
    throw new Error(`Separate destroy commands are joined as alternatives instead of steps: ${joined[0]}`);
};
