import { Schema } from "effect";

export const PROFILE_SORTS = ["self", "wall", "cpu", "memory", "calls"] as const;
export const ProfileSort = Schema.Literals(PROFILE_SORTS);
export type ProfileSort = typeof ProfileSort.Type;

const runFields = {
  id: Schema.String.annotate({ description: "Run id, as `lando profile:show` takes it." }),
  method: Schema.optionalKey(Schema.String).annotate({
    description:
      "HTTP request method, or `CLI` for a PHP script. Absent only for a run that something other than Lando stored without one.",
  }),
  url: Schema.String.annotate({
    description:
      "Request path and the names of its query parameters, each value replaced by `*`. For a script, its file name, and its command when the first argument reads like one.",
  }),
  wallMicroseconds: Schema.Number.annotate({ description: "Elapsed time of the whole run." }),
  cpuMicroseconds: Schema.Number.annotate({ description: "CPU time of the whole run." }),
  peakMemoryBytes: Schema.Number.annotate({
    description: "How far the run raised PHP's peak memory use.",
  }),
};

export const ProfileRun = Schema.Struct({
  ...runFields,
  startedAt: Schema.String.annotate({ description: "UTC RFC 3339 time the run started." }),
});
export type ProfileRun = typeof ProfileRun.Type;

export const ProfileFunction = Schema.Struct({
  name: Schema.String.annotate({
    description:
      "Function name. `main()` is the script itself, outside any function. A recursive function is one entry.",
  }),
  calls: Schema.Number,
  selfWallMicroseconds: Schema.Number.annotate({
    description: "Elapsed time in the function itself, without the functions it called.",
  }),
  wallMicroseconds: Schema.Number.annotate({
    description:
      "Elapsed time in the function and everything it called. Recursive calls are not counted twice.",
  }),
  selfCpuMicroseconds: Schema.Number,
  cpuMicroseconds: Schema.Number,
  selfMemoryBytes: Schema.Number.annotate({
    description: "Memory the function itself kept; negative when it freed more than it allocated.",
  }),
  memoryBytes: Schema.Number,
});
export type ProfileFunction = typeof ProfileFunction.Type;

export const ProfileCall = Schema.Struct({
  name: Schema.String,
  calls: Schema.Number,
  wallMicroseconds: Schema.Number.annotate({
    description:
      "Elapsed time of these calls and everything called from them. Recursive calls are not counted twice.",
  }),
  cpuMicroseconds: Schema.Number,
  memoryBytes: Schema.Number,
});
export type ProfileCall = typeof ProfileCall.Type;

export const ProfileListResult = Schema.Struct({
  service: Schema.String.annotate({ description: "XHGui service that stores the runs." }),
  total: Schema.Number.annotate({ description: "Number of stored runs, including those not listed." }),
  runs: Schema.Array(ProfileRun).annotate({ description: "Most recently stored run first." }),
});
export type ProfileListResult = typeof ProfileListResult.Type;

export const ProfileShowResult = Schema.Struct({
  service: Schema.String.annotate({ description: "XHGui service that stores the run." }),
  run: ProfileRun,
  sort: ProfileSort.annotate({
    description: "Order of the entries. Callers and callees are always by `wall`.",
  }),
  totalCalls: Schema.Number.annotate({ description: "Function calls in the whole run." }),
  totalFunctions: Schema.Number.annotate({
    description: "Functions in the whole run, including those not returned.",
  }),
  functions: Schema.Array(ProfileFunction).annotate({
    description: "The first functions in the requested order, or only the one `--function` names.",
  }),
  totalCallers: Schema.optionalKey(Schema.Number),
  callers: Schema.optionalKey(Schema.Array(ProfileCall)).annotate({
    description: "With `--function`: the functions that call it, and the cost of their calls to it.",
  }),
  totalCallees: Schema.optionalKey(Schema.Number),
  callees: Schema.optionalKey(Schema.Array(ProfileCall)).annotate({
    description: "With `--function`: the functions it calls, and the cost of its calls to them.",
  }),
});
export type ProfileShowResult = typeof ProfileShowResult.Type;

/** A run as the reader returns it, before its start time is formatted. */
export const StoredRun = Schema.Struct({
  ...runFields,
  method: Schema.NullOr(Schema.String),
  startedAtSeconds: Schema.Number,
});
export type StoredRun = typeof StoredRun.Type;
