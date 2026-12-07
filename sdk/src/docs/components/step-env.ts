import { Schema } from "effect";
import { APP_ENVIRONMENT_KEY } from "../../schema/global-config-map-limits.ts";

export const stepEnv = Schema.Record(Schema.String, Schema.String)
  .pipe(
    Schema.check(
      Schema.makeFilter((value) => Object.keys(value).every((key) => APP_ENVIRONMENT_KEY.test(key)), {
        message: "Environment variable names must be POSIX identifiers.",
        toJsonSchema: () => [{ propertyNames: { pattern: APP_ENVIRONMENT_KEY.source } }, true],
      }),
    ),
  )
  .annotate({
    description:
      "Environment variables for this command only, in a <Hidden> step or a scenario with render={false}. A value starting with ./ or ../ resolves against the scenario directory.",
  });
