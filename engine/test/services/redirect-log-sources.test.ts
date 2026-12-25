import { describe, expect, test } from "bun:test";

import { AbsolutePath, type LogSource, LogSourceId } from "@lando/sdk/schema";

import {
  redirectLogSourceBuildSteps,
  runtimeFollowLogSources,
} from "../../src/services/redirect-log-sources";

const source = (input: {
  readonly id: string;
  readonly path: string;
  readonly strategy: "redirect" | "follow";
  readonly stream?: LogSource["stream"];
}): LogSource => ({
  id: LogSourceId.make(input.id),
  path: AbsolutePath.make(input.path),
  stream: input.stream ?? "stderr",
  strategy: input.strategy,
  required: false,
  timestamps: false,
});

describe("redirectLogSourceBuildSteps", () => {
  test("never emits filesystem build steps or followers for native aliases", () => {
    // Given two logical names sharing a native daemon pipe.
    const logSources: LogSource[] = [
      { id: LogSourceId.make("access"), strategy: "console", stream: "stderr" },
      { id: LogSourceId.make("error"), strategy: "console", stream: "stderr" },
    ];
    // When reifying the sources.
    const steps = redirectLogSourceBuildSteps({ base: "lando", logSources });
    // Then aliases need neither file preparation nor runtime followers.
    expect(steps).toEqual([]);
    expect(runtimeFollowLogSources(logSources)).toEqual([]);
  });

  test("emits argv-safe parent creation immediately before a stdout redirect", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({
          id: "access",
          path: "/usr/local/apache2/logs/access_log",
          strategy: "redirect",
          stream: "stdout",
        }),
      ],
    });

    expect(steps).toEqual([
      {
        id: "lando-log-redirect-mkdir:access",
        phase: "build",
        command: ["mkdir", "-p", "/usr/local/apache2/logs"],
        user: "root",
      },
      {
        id: "lando-log-redirect:access",
        phase: "build",
        command: ["ln", "-sf", "/dev/stdout", "/usr/local/apache2/logs/access_log"],
        user: "root",
      },
    ]);
  });

  test("emits argv-safe parent creation immediately before a stderr redirect", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({
          id: "error",
          path: "/usr/local/apache2/logs/error_log",
          strategy: "redirect",
          stream: "stderr",
        }),
      ],
    });

    expect(steps).toEqual([
      {
        id: "lando-log-redirect-mkdir:error",
        phase: "build",
        command: ["mkdir", "-p", "/usr/local/apache2/logs"],
        user: "root",
      },
      {
        id: "lando-log-redirect:error",
        phase: "build",
        command: ["ln", "-sf", "/dev/stderr", "/usr/local/apache2/logs/error_log"],
        user: "root",
      },
    ]);
  });

  test("declares root so a non-root service user cannot starve mkdir and ln", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({
          id: "access",
          path: "/var/log/php-fpm/access.log",
          strategy: "redirect",
          stream: "stdout",
        }),
      ],
    });

    expect(steps.every((step) => step.user === "root")).toBe(true);
  });

  test("emits no step for a follow source", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [source({ id: "slow-query", path: "/var/lib/mysql/slow.log", strategy: "follow" })],
    });

    expect(steps).toEqual([]);
  });

  test("creates the nested parent directory for a redirect source", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [source({ id: "nested", path: "/var/log/services/php/access.log", strategy: "redirect" })],
    });

    expect(steps[0]?.command).toEqual(["mkdir", "-p", "/var/log/services/php"]);
    expect(steps[1]?.command).toEqual(["ln", "-sf", "/dev/stderr", "/var/log/services/php/access.log"]);
  });

  test("uses the container root as the parent for a root-level redirect path", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [source({ id: "root", path: "/service.log", strategy: "redirect" })],
    });

    expect(steps[0]?.command).toEqual(["mkdir", "-p", "/"]);
    expect(steps[1]?.command).toEqual(["ln", "-sf", "/dev/stderr", "/service.log"]);
  });

  test("returns [] for a non-lando base even if a redirect source slips through", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "l337",
      logSources: [
        source({ id: "access", path: "/var/log/access.log", strategy: "redirect", stream: "stdout" }),
      ],
    });

    expect(steps).toEqual([]);
  });

  test("orders steps by source id, creates a shared parent once, and skips follow sources", () => {
    // Given: each build step commits an image layer, and a second `mkdir -p` of
    // a parent the first one created changes nothing.
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({ id: "error", path: "/logs/error_log", strategy: "redirect", stream: "stderr" }),
        source({ id: "slow", path: "/logs/slow.log", strategy: "follow" }),
        source({ id: "access", path: "/logs/access_log", strategy: "redirect", stream: "stdout" }),
      ],
    });

    expect(steps.map((step) => [step.id, step.command])).toEqual([
      ["lando-log-redirect-mkdir:access", ["mkdir", "-p", "/logs"]],
      ["lando-log-redirect:access", ["ln", "-sf", "/dev/stdout", "/logs/access_log"]],
      ["lando-log-redirect:error", ["ln", "-sf", "/dev/stderr", "/logs/error_log"]],
    ]);
  });

  test("creates each distinct parent right before its first redirect", () => {
    const steps = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({ id: "a", path: "/logs/a/one.log", strategy: "redirect" }),
        source({ id: "b", path: "/logs/b/two.log", strategy: "redirect" }),
        source({ id: "c", path: "/logs/a/three.log", strategy: "redirect" }),
      ],
    });

    expect(steps.map((step) => step.command)).toEqual([
      ["mkdir", "-p", "/logs/a"],
      ["ln", "-sf", "/dev/stderr", "/logs/a/one.log"],
      ["mkdir", "-p", "/logs/b"],
      ["ln", "-sf", "/dev/stderr", "/logs/b/two.log"],
      ["ln", "-sf", "/dev/stderr", "/logs/a/three.log"],
    ]);
  });

  test("produces identical output for identical input (idempotent content)", () => {
    const input = {
      base: "lando" as const,
      logSources: [
        source({ id: "access", path: "/logs/access_log", strategy: "redirect", stream: "stdout" as const }),
      ],
    };

    expect(redirectLogSourceBuildSteps(input)).toEqual(redirectLogSourceBuildSteps(input));
  });

  test("encodes stream and path so a changed source yields a different command", () => {
    const before = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [
        source({ id: "access", path: "/logs/access_log", strategy: "redirect", stream: "stdout" }),
      ],
    });
    const after = redirectLogSourceBuildSteps({
      base: "lando",
      logSources: [source({ id: "access", path: "/logs/other_log", strategy: "redirect", stream: "stdout" })],
    });

    expect(before[1]?.command).not.toEqual(after[1]?.command);
  });
});

describe("runtimeFollowLogSources", () => {
  test("keeps follow sources and excludes redirect sources", () => {
    const follow = source({ id: "slow-query", path: "/var/lib/mysql/slow.log", strategy: "follow" });
    const result = runtimeFollowLogSources([
      source({ id: "access", path: "/logs/access_log", strategy: "redirect", stream: "stdout" }),
      follow,
    ]);

    expect(result).toEqual([follow]);
  });

  test("returns [] when every source is a redirect (no follower scheduled)", () => {
    const result = runtimeFollowLogSources([
      source({ id: "access", path: "/logs/access_log", strategy: "redirect", stream: "stdout" }),
      source({ id: "error", path: "/logs/error_log", strategy: "redirect", stream: "stderr" }),
    ]);

    expect(result).toEqual([]);
  });
});
