import { PROCESS_USER_EXTENSION_KEY } from "@lando/container-runtime/project-user-realization";
import type { ServiceProjectUser } from "@lando/sdk/schema";
import { projectUserExecUser } from "../services/execution-identity.ts";

/**
 * The runtime process identity a derived service takes from its source's
 * realized project user, unless the source supplies its own process user.
 * Keeping it off `ServicePlan.user` leaves the source's image build and home
 * decisions untouched.
 */
export const derivedProcessUserExtension = (input: {
  readonly derivedFrom: string | undefined;
  readonly authoredUser: string | undefined;
  readonly processUser: string | undefined;
  readonly projectUser: ServiceProjectUser | undefined;
}): Partial<Record<typeof PROCESS_USER_EXTENSION_KEY, string>> => {
  const user =
    input.derivedFrom !== undefined && input.authoredUser === undefined && input.processUser === undefined
      ? projectUserExecUser(input.projectUser)
      : undefined;
  return user === undefined ? {} : { [PROCESS_USER_EXTENSION_KEY]: user };
};
