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
      default: "self",
      description:
        "Order of the functions: self wall time, wall time including called functions, self cpu time, self memory, or calls.",
    },
    limit: limitFlag(25, "functions"),
  },
  resultSchema: ProfileShowResult,
  run: (input) =>
    showProfile({
      id: typeof input.args.id === "string" ? input.args.id : undefined,
      sort: PROFILE_SORTS.find((sort) => sort === input.flags.sort) ?? "self",
      limit: Number(input.flags.limit),
    }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildProfileShowDocument(result, yield* Clock.currentTimeMillis));
  }),
} as const satisfies ExecutableCommandSpec<ProfileShowResult>;
