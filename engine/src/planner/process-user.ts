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
