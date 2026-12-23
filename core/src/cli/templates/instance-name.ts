// Match a literal name usable as a file stem on every supported platform.
// Keep the Windows device-name check case-insensitive for prompt consumers that take a regex source.
export const portableTemplateInstancePattern =
  /^(?!(?:[Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Mm][0-9]|[Ll][Pp][Tt][0-9])(?:\.|$))[a-zA-Z0-9._ -]*[a-zA-Z0-9_-]$/u;

/** Where the Lando fragment of a template instance lives, relative to the project root. */
export const templateFragmentPath = (instance: string): string => `.lando/${instance}.yml`;
