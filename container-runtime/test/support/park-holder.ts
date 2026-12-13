import { CONTAINER_HELPER_PARK_EXECUTABLE } from "../../src/container-helper.ts";

/**
 * Whether a fake engine's create body runs Lando's park holder instead of the service's program,
 * so the fake writes none of that program's output, as a real engine would not.
 */
export const createsParkHolder = (createBody: unknown): boolean => {
  if (typeof createBody !== "object" || createBody === null) return false;
  const entrypoint: unknown = Reflect.get(createBody, "Entrypoint");
  return Array.isArray(entrypoint) && entrypoint[0] === CONTAINER_HELPER_PARK_EXECUTABLE;
};
