import { describe, expect, test } from "bun:test";
import { observedStopSignalName, parseStopSignal } from "../src/stop-signal.ts";

describe("parseStopSignal", () => {
  test.each([
    ["SIGTERM", 15, "SIGTERM"],
    ["TERM", 15, "SIGTERM"],
    ["sigterm", 15, "SIGTERM"],
    [" 15 ", 15, "SIGTERM"],
    ["15", 15, "SIGTERM"],
    ["SIGUSR1", 10, "SIGUSR1"],
    ["1", 1, "SIGHUP"],
    ["9", 9, "SIGKILL"],
    ["19", 19, "SIGSTOP"],
    ["34", 34, "34"],
    ["64", 64, "64"],
    ["RTMIN", 34, "34"],
    ["SIGRTMIN", 34, "34"],
    ["sigrtmin", 34, "34"],
    ["RTMIN+0", 34, "34"],
    ["RTMIN+3", 37, "37"],
    ["RTMAX", 64, "64"],
    ["SIGRTMAX", 64, "64"],
    ["sigrtmax", 64, "64"],
    ["RTMAX-0", 64, "64"],
    ["RTMAX-30", 34, "34"],
    ["IOT", 6, "SIGABRT"],
    ["POLL", 29, "SIGIO"],
  ])("canonicalizes %s to %d/%s", (text, number, name) => {
    expect(parseStopSignal(text)).toEqual({ number, name });
  });

  test.each([
    "",
    "   ",
    "0",
    "65",
    "1.5",
    "TERM2",
    "SIG",
    "SIGBANANA",
    "+15",
    "RTMIN+99",
    // 32 and 33 are realtime signals to the kernel but reserved by libc and Go.
    "32",
    "33",
    "RTMIN-1",
    "RTMIN-2",
    "RTMAX+0",
    "RTMIN+",
    "RTMAX-",
    "RTMAX-99",
    "RTMIN-1",
    "15 16",
    // The helper's reaper consumes SIGCHLD and Go's runtime preempts with SIGURG.
    "SIGCHLD",
    "CHLD",
    "CLD",
    "17",
    "SIGURG",
    "23",
  ])("rejects %p", (text) => {
    expect(parseStopSignal(text)).toBeUndefined();
  });
});

describe("observedStopSignalName", () => {
  test.each([
    ["15", "SIGTERM"],
    ["SIGINT", "SIGINT"],
    ["quit", "SIGQUIT"],
    // A container may carry a signal Lando never requests itself.
    ["17", "SIGCHLD"],
    ["SIGURG", "SIGURG"],
    ["32", "32"],
    ["RTMIN+3", "37"],
  ])("names %s as %s", (text, name) => {
    expect(observedStopSignalName(text)).toBe(name);
  });

  test.each(["", "0", "65", "SIGBANANA", "RTMIN+99"])("does not name %p", (text) => {
    expect(observedStopSignalName(text)).toBeUndefined();
  });
});
