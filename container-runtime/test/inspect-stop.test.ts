import { expect, test } from "bun:test";
import { stopObservationFromInspect } from "../src/podman/inspect-stop.ts";

test.each([
  [
    "Podman compat (decimal string)",
    { StopSignal: "15", StopTimeout: 10 },
    { signal: "SIGTERM", gracePeriodSeconds: 10 },
  ],
  ["libpod (number)", { StopSignal: 2, StopTimeout: 7 }, { signal: "SIGINT", gracePeriodSeconds: 7 }],
  ["Docker (name, no timeout)", { StopSignal: "SIGQUIT" }, { signal: "SIGQUIT" }],
  [
    "an explicit zero grace",
    { StopSignal: "SIGTERM", StopTimeout: 0 },
    { signal: "SIGTERM", gracePeriodSeconds: 0 },
  ],
  ["a signal Lando cannot request", { StopSignal: "17" }, { signal: "SIGCHLD" }],
  ["a realtime signal", { StopSignal: "SIGRTMIN+3" }, { signal: "37" }],
  ["Podman compat SIGINT", { StopSignal: "2" }, { signal: "SIGINT" }],
  ["a signal spelling Lando does not recognize", { StopSignal: "SIGBANANA" }, { signal: "SIGBANANA" }],
  ["an out-of-range signal number", { StopSignal: "99" }, { signal: "99" }],
])("reports the stop settings of %s", (_engine, Config, expected) => {
  expect(stopObservationFromInspect({ Config })).toEqual(expected);
});

test.each([
  ["an empty signal", { StopSignal: "", StopTimeout: 7 }, { gracePeriodSeconds: 7 }],
  ["a fractional signal", { StopSignal: 1.5, StopTimeout: 7 }, { gracePeriodSeconds: 7 }],
  ["a negative timeout", { StopSignal: "SIGINT", StopTimeout: -1 }, { signal: "SIGINT" }],
  ["a fractional timeout", { StopSignal: "SIGINT", StopTimeout: 2.5 }, { signal: "SIGINT" }],
  ["a string timeout", { StopSignal: "SIGINT", StopTimeout: "10" }, { signal: "SIGINT" }],
])("keeps the valid value when the other is %s", (_case, Config, expected) => {
  expect(stopObservationFromInspect({ Config })).toEqual(expected);
});

test.each([
  undefined,
  null,
  {},
  { Config: null },
  { Config: {} },
  { Config: { StopSignal: "", StopTimeout: null } },
])("reports nothing when the inspection carries no stop settings: %j", (body) => {
  expect(stopObservationFromInspect(body)).toBeUndefined();
});
