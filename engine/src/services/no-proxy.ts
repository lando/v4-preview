/** Names and addresses a container reaches without a corporate proxy, wherever Lando gives it one. */
const CONTAINER_LOCAL = ["localhost", "127.0.0.1", "::1", ".internal"] as const;

const ordinal = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * `NO_PROXY` entries for a container: the given entries and the container-local ones, once each in a
 * stable order. curl honors `*` only when it is the whole value, so it replaces the list.
 */
export const containerNoProxy = (entries: Iterable<string>): readonly string[] => {
  const unique = new Set(
    [...entries, ...CONTAINER_LOCAL]
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry !== ""),
  );
  return unique.has("*") ? ["*"] : [...unique].sort(ordinal);
};
