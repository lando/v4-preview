import type { ExecutableCommandFlagSpec } from "@lando/sdk/plugins";

const MAX_LIMIT = 1000;

export const limitFlag = (fallback: number, what: string) =>
  ({
    type: "number",
    valueType: "integer",
    default: fallback,
    description: `Number of ${what} to show, 1 to ${MAX_LIMIT}.`,
    parse: (input: string) => {
      const value = Number(input);
      if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT)
        throw new RangeError(`--limit must be a whole number from 1 to ${MAX_LIMIT}`);
      return value;
    },
  }) as const satisfies ExecutableCommandFlagSpec;
