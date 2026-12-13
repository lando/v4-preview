// RFC 3986 path bytes (`pchar` + `/`), kept unencoded for Podman's `unix://` URL parser.
const UNENCODED_SOCKET_PATH_BYTES = new Set(
  Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/-._~!$&'()*+,;=:@", "ascii"),
);

/**
 * Format a Podman `unix://` socket URI with RFC 3986 path percent-encoding over UTF-8 bytes so
 * Podman's URL parser never splits on `#`/`?` or decodes literal `%XX` sequences in the path.
 */
export const managedPodmanSocketUrl = (socketPath: string): string => {
  let encoded = "";
  for (const byte of Buffer.from(socketPath, "utf8")) {
    encoded += UNENCODED_SOCKET_PATH_BYTES.has(byte)
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `unix://${encoded}`;
};

/**
 * Whether an argv socket argument targets `socketPath`, matching both the percent-encoded URI and
 * pre-encoding raw `unix://<socketPath>` daemons.
 */
export const isManagedPodmanSocketArg = (arg: string, socketPath: string): boolean =>
  arg === managedPodmanSocketUrl(socketPath) || arg === `unix://${socketPath}`;
