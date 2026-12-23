import { posix } from "node:path";

import { type PreparedBuildStep, copyDestinations } from "./image-build-ca.ts";

/**
 * Whether a derived build step writes under a `VOLUME` the base image declares.
 *
 * Docker's classic builder discards build-step changes under a declared volume;
 * BuildKit keeps them. Podman/Buildah keeps them either way, so only the Docker
 * path consults this. Detection is textual and conservative: an absolute path in
 * a step command, or a `COPY` destination, that equals a volume path, sits under
 * it, or is an ancestor of it (a recursive `chown`/`rm` of the ancestor reaches
 * the volume) counts as touching. A path assembled only at run time (a variable,
 * a relative path under an inherited `WORKDIR`) names no absolute path here and
 * is not detected; naming the volume path in the step is what opts the build
 * into BuildKit.
 */

// Absolute paths in shell text or argv tokens. The preceding character class
// keeps `name=/data`, `--dir=/data`, `:/data` lists, and quoted paths visible
// while a path glued to a word (`foo/data`) stays a relative path.
const ABSOLUTE_PATH = /(?:^|[\s"'`=:(;|&<>])(\/[^\s"'`$;|&<>(){}[\],:]*)/gu;

const normalizePath = (value: string): string => {
  const normalized = posix.normalize(value).replace(/\/+$/u, "");
  return normalized === "" ? "/" : normalized;
};

const commandPaths = (command: string | ReadonlyArray<string>): ReadonlyArray<string> => {
  const texts = typeof command === "string" ? [command] : command;
  return texts.flatMap((text) =>
    [...text.matchAll(ABSOLUTE_PATH)].flatMap((match) =>
      match[1] === undefined ? [] : [normalizePath(match[1])],
    ),
  );
};

const stepPaths = (step: PreparedBuildStep): ReadonlyArray<string> => [
  ...commandPaths(step.command),
  ...copyDestinations(step).map(normalizePath),
];

/** Whether any step names an absolute path at all, so volume paths are worth reading. */
export const derivedStepsMayTouchVolume = (steps: ReadonlyArray<PreparedBuildStep>): boolean =>
  steps.some((step) => stepPaths(step).length > 0);

const touches = (path: string, volume: string): boolean =>
  path === volume ||
  path.startsWith(volume === "/" ? "/" : `${volume}/`) ||
  volume.startsWith(path === "/" ? "/" : `${path}/`);

export const derivedStepsTouchVolumes = (
  steps: ReadonlyArray<PreparedBuildStep>,
  volumes: ReadonlyArray<string>,
): boolean => {
  if (volumes.length === 0) return false;
  const normalizedVolumes = volumes.map(normalizePath);
  return steps.some((step) =>
    stepPaths(step).some((path) => normalizedVolumes.some((volume) => touches(path, volume))),
  );
};
