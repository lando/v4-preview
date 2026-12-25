import { basename } from "node:path";

import { scratchIdForInstanceRoot } from "@lando/engine/scratch-app/identity";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { makeLandoPaths } from "@lando/paths";
import { AppIdReservedError } from "@lando/sdk/errors";
import type { RecipePrompt } from "@lando/sdk/schema";
import { Effect } from "effect";

const APP_NAME_PROMPT = "name";
const FALLBACK_APP_NAME = "app";

export const defaultAppNameFromCwd = (cwd: string): string => {
  const slug = basename(cwd)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") return FALLBACK_APP_NAME;
  return /^[a-z]/.test(slug) && reservedAppNameError(slug) === undefined
    ? slug
    : `${FALLBACK_APP_NAME}-${slug}`;
};

export const withAppNameDefault = (
  prompts: ReadonlyArray<RecipePrompt>,
  cwd: string,
): ReadonlyArray<RecipePrompt> => {
  const fallback = defaultAppNameFromCwd(cwd);
  return prompts.map((prompt) => {
    if (prompt.name !== APP_NAME_PROMPT || prompt.type !== "text" || prompt.default !== undefined) {
      return prompt;
    }
    return { ...prompt, default: fallback };
  });
};

/** Refuses a reserved name, except a scratch app's own id in its managed root. */
export const refuseReservedAppName = (
  name: unknown,
  directory: string,
  userDataRoot: string | undefined,
): Effect.Effect<void, AppIdReservedError> => {
  const error = typeof name === "string" ? reservedAppNameError(name) : undefined;
  if (error === undefined) return Effect.void;
  if (
    userDataRoot !== undefined &&
    scratchIdForInstanceRoot(makeLandoPaths({ userDataRoot }).scratchDir, directory) === name
  )
    return Effect.void;
  const { reserved, suggested } = error;
  return Effect.fail(
    new AppIdReservedError({
      reserved,
      ...(suggested === undefined ? {} : { suggested }),
      remediation: `Choose a different app name${suggested === undefined ? "." : `, e.g. --name ${suggested}.`}`,
    }),
  );
};
