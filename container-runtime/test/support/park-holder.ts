import { Effect } from "effect";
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

/** Whether a fake engine's create names an image on the reserved `.invalid` domain, which no engine can pull. */
export const createsUnavailableImage = (createBody: unknown): boolean =>
  typeof createBody === "object" &&
  createBody !== null &&
  String(Reflect.get(createBody, "Image")).includes(".invalid/");

/**
 * Keeps a fake engine's container wait pending while the contract's long-running program runs. Any
 * other program is taken to end on its own, so its wait settles and the container stops.
 */
export const settleContainerWait = (
  path: string,
  { configs, running }: { readonly configs: ReadonlyMap<string, unknown>; readonly running: Set<string> },
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const id = /\/containers\/([^/]+)\/wait$/u.exec(path)?.[1];
    if (id === undefined) return Effect.void;
    const name = decodeURIComponent(id).replace(/(?:-g\d+)?-id$/u, "");
    const config = configs.get(name);
    const command: unknown = typeof config === "object" && config !== null ? Reflect.get(config, "Cmd") : [];
    if (
      running.has(name) &&
      Array.isArray(command) &&
      command.some((part) => String(part).includes("setInterval"))
    )
      return Effect.never;
    running.delete(name);
    return Effect.void;
  });
