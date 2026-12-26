import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { Clock, Effect } from "effect";

import { listProfiles } from "../profiler.ts";
import { buildProfileListDocument } from "../render.ts";
import { ProfileListResult } from "../schemas.ts";
import { limitFlag } from "./limit.ts";

export const spec = {
  id: "profile:list",
  namespace: "profile",
  bootstrap: "app",
  flags: { limit: limitFlag(20, "runs") },
  resultSchema: ProfileListResult,
  run: (input) => listProfiles(Number(input.flags.limit)),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildProfileListDocument(result, yield* Clock.currentTimeMillis));
  }),
} as const satisfies ExecutableCommandSpec<ProfileListResult>;
