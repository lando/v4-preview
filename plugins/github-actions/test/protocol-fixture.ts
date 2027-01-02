import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";

export const fixtureRedaction = () => {
  const values: string[] = [];
  return {
    registerValues: (added: readonly string[]) =>
      Effect.sync(() => {
        values.push(...added);
      }),
    forProfile: (profile: "secrets") => Effect.sync(() => createRedactor(profile, { values })),
  };
};
