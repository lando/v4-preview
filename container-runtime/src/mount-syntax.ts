const windowsDriveRoot = /^(?:\\\\\?\\)?[A-Za-z]:[\\/]/u;
const shortMountDelimiters = /[:\r\n]/u;

export const requiresLongMountSyntax = (target: string, bindSource?: string): boolean =>
  // Windows-aware short parsers consume the drive colon as part of the source.
  // Commas only delimit options in short syntax, not either path.
  bindSource === undefined
    ? target.includes(":")
    : shortMountDelimiters.test(target) ||
      shortMountDelimiters.test(bindSource.replace(windowsDriveRoot, ""));
