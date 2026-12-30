/** Pure syntax shared by the resolver and the dependency-free redaction path. */
export const parseReferenceSyntax = (raw: string) => {
  if (raw.trim() !== raw || raw === "..") return undefined;
  if (/^[A-Za-z0-9_.-]+$/.test(raw)) return { raw, key: raw };

  const separator = raw.indexOf("://");
  if (separator < 0) return undefined;
  const scheme = raw.slice(0, separator);
  const key = raw.slice(separator + 3);
  if (!/^[a-z][a-z0-9-]*$/.test(scheme)) return undefined;

  const queryStart = key.indexOf("?");
  const path = queryStart < 0 ? key : key.slice(0, queryStart);
  if (queryStart >= 0 && !/^\?[a-z][a-z0-9-]*=[A-Za-z0-9_.-]+$/.test(key.slice(queryStart))) return undefined;
  const segments = path.split("/");
  if (
    segments.length < 2 ||
    segments.length > 4 ||
    segments.some(
      (segment) =>
        !/^[A-Za-z0-9 _.-]+$/.test(segment) || segment.trim().length === 0 || segment.trim() === "..",
    )
  )
    return undefined;

  return { raw, scheme, key };
};
