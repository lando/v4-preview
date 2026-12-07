import { expect, test } from "bun:test";
import { Effect } from "effect";
import { hostChangeStepRunner } from "../../src/host-changes/apply.ts";
import * as ProcessRunner from "../../src/services/process-runner.ts";
import { change } from "./fixtures.ts";

test("an unprivileged host-change step returns a failed result when its process times out", async () => {
  const runner = hostChangeStepRunner(
    change({
      steps: [
        {
          id: "wait",
          summary: "Wait for acknowledgement",
          argv: [process.execPath, "-e", "setTimeout(() => {}, 500)"],
          privileged: false,
          when: "always",
          timeoutMs: 20,
        },
      ],
    }),
    { runner: ProcessRunner.service, redact: String },
  );

  const result = await Effect.runPromise(runner.run("wait"));

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("timed out");
});
