import type { ServiceProcessUser, ServiceProjectUser } from "@lando/sdk/schema";

const NUMERIC_PAIR = /^([0-9]+):([0-9]+)$/u;

const composedNumericIds = (
  user: string | undefined,
): { readonly uid: number; readonly gid: number } | undefined => {
  if (user === undefined) return undefined;
  const pair = NUMERIC_PAIR.exec(user);
  if (pair === null) return undefined;
  const uid = Number(pair[1]);
  const gid = Number(pair[2]);
  return Number.isSafeInteger(uid) && Number.isSafeInteger(gid) ? { uid, gid } : undefined;
};

/**
 * Resolves the one main-process identity every runtime consumer and `lando info`
 * read, in precedence order:
 *
 * 1. a clone-local `user:` override (a job or feature clone);
 * 2. the composed `user:` when it is the numeric pair the project user was
 *    resolved from, replaced by the realized project user's ids;
 * 3. any other non-empty composed `user:`;
 * 4. otherwise the image's configured user.
 *
 * A clone without its own `user:` inherits the parent's composed identity, so it
 * inherits that substitution too.
 */
export const resolveServiceProcessUser = (input: {
  readonly cloneLocalUser?: string | undefined;
  readonly composedUser?: string | undefined;
  readonly numericCreateSubstitution?: { readonly uid: number; readonly gid: number } | undefined;
  readonly projectUser?: ServiceProjectUser | undefined;
}): ServiceProcessUser => {
  if (input.cloneLocalUser !== undefined && input.cloneLocalUser.length > 0)
    return { source: "user", user: input.cloneLocalUser };
  const composedUser = input.composedUser;
  const numeric = composedNumericIds(composedUser);
  if (
    numeric !== undefined &&
    input.numericCreateSubstitution !== undefined &&
    input.projectUser !== undefined &&
    numeric.uid === input.numericCreateSubstitution.uid &&
    numeric.gid === input.numericCreateSubstitution.gid
  )
    return {
      source: "project-user",
      user: `${input.projectUser.uid}:${input.projectUser.gid}`,
    };
  if (composedUser !== undefined && composedUser.length > 0) return { source: "user", user: composedUser };
  return { source: "image" };
};
