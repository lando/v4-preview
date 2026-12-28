import { expect, test } from "bun:test";
import { RedactionService, makeRedactionOwner, makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { bunSelfRun } from "../../src/cli/commands/bun-self-runner";
import { withProcess } from "../_support/process-runner";
import { withEnvVar } from "../_support/temp-cwd.ts";

test.each([
  [false, "http://"],
  [true, "http://"],
  [false, ""],
  [true, ""],
])(
  "projected proxy credentials are masked before child observation with runtime service %s and scheme %j",
  async (registered, scheme) => {
    const owner = makeRedactionOwner();
    const password = "projected-proxy-credential-canary";
    const effect = bunSelfRun({
      argv: ["install"],
      output: "quiet",
      networkPlan: {
        trustHost: true,
        caCertPaths: [],
        proxy: { https: `${scheme}proxy-user:${password}@proxy.invalid:8080`, noProxy: [] },
      },
    }).pipe(
      withProcess(async () => {
        if (registered) {
          const redactor = await Effect.runPromise(owner.service.forProfile("secrets"));
          expect(redactor.redactString(password)).not.toContain(password);
        }
        return { exitCode: 1, stderr: `Connection failed: ${password}` };
      }),
    );
    try {
      const result = await Effect.runPromise(
        registered ? effect.pipe(Effect.provideService(RedactionService, owner.service)) : effect,
      );
      expect(result.mode).toBe("collected");
      expect(JSON.stringify(result)).not.toContain(password);
    } finally {
      owner.dispose();
    }
  },
);

test.each([
  { source: "host", registered: true, expected: "user root" },
  { source: "host", registered: false, expected: "user root" },
  { source: "caller", registered: true, expected: "user [redacted]" },
  { source: "caller", registered: false, expected: "user [redacted]" },
])(
  "DB_PASSWORD=root from the $source environment prints $expected with runtime service $registered",
  async ({ source, registered, expected }) => {
    const effect = bunSelfRun({
      argv: ["fixture"],
      output: "quiet",
      ...(source === "caller" ? { env: { DB_PASSWORD: "root" } } : {}),
    }).pipe(withProcess(async () => ({ exitCode: 0, stdout: "user root" })));
    const run = () =>
      Effect.runPromise(
        registered ? effect.pipe(Effect.provideService(RedactionService, makeRedactionService())) : effect,
      );
    const result = source === "host" ? await withEnvVar("DB_PASSWORD", "root", run) : await run();
    expect(result).toMatchObject({ mode: "collected", stdout: expected });
  },
);
