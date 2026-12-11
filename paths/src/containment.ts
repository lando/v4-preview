import path from "node:path";

/** Lexical containment, including root equality; defaults to the native host and performs no filesystem IO. */
export const isPathWithin = (
  root: string,
  candidate: string,
  pathApi: Pick<typeof path, "relative" | "sep" | "isAbsolute"> = path,
): boolean => {
  const rel = pathApi.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel));
};
