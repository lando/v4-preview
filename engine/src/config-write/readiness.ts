import { assertReadableRoot } from "@lando/landofile/service";
import { Effect } from "effect";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";

export const assertConfigReadable = Effect.fnUntraced(function* (appRoot: string) {
  const inputs = yield* scopedLandofileRuntimeInputs;
  yield* assertReadableRoot(appRoot, inputs);
});
