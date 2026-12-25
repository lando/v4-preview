import { CommandInputValidationError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { Clock, Effect } from "effect";

import { showProfile } from "../profiler.ts";
import { buildProfileShowDocument } from "../render.ts";
import { PROFILE_SORTS, ProfileShowResult } from "../schemas.ts";
import { limitFlag } from "./limit.ts";

export const spec = {
  id: "profile:show",
  namespace: "profile",
  bootstrap: "app",
  args: {
    id: { type: "string", description: "Run id from `lando profile:list`. The newest run when omitted." },
  },
  flags: {
    sort: {
      type: "option",
      options: PROFILE_SORTS,
      description:
        "Order of the functions: self wall time (the default), wall time including called functions, self cpu time, self memory, or calls.",
    },
    function: {
      type: "string",
      description: "Show only this function, with the functions that call it and the functions it calls.",
    },
    limit: limitFlag(25, "functions, callers, or callees"),
  },
  resultSchema: ProfileShowResult,
  run: Effect.fnUntraced(function* (input) {
    const name = input.flags.function;
    const sort = PROFILE_SORTS.find((option) => option === input.flags.sort);
    if (typeof name === "string" && sort !== undefined) {
      return yield* new CommandInputValidationError({
        message: "--sort cannot be used with --function, which always lists the slowest calls first.",
        target: "profile:show",
        field: "sort",
        kind: "flag",
        reason: "constraint",
        remediation: "Leave out --sort to see one function, or leave out --function to sort all of them.",
      });
    }
    return yield* showProfile({
      id: typeof input.args.id === "string" ? input.args.id : undefined,
      view: typeof name === "string" ? { by: "function", name } : { by: "sort", sort: sort ?? "self" },
      limit: Number(input.flags.limit),
    });
  }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildProfileShowDocument(result, yield* Clock.currentTimeMillis));
  }),
} as const satisfies ExecutableCommandSpec<ProfileShowResult>;
