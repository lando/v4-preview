// Run only in the disposable test directory from test_transport.py.
import assert from "node:assert/strict";
import { Effect } from "effect";
import { makeSocketDockerApiClient } from "../../container-runtime/src/docker/api-client.ts";
import { diagnosePrimaryProvider } from "../../core/src/cli/commands/doctor-provider.ts";

const fixture = process.argv[2];
assert.match(fixture, /^PRIVATE-[0-9a-f]{16}\.sock$/);
const client = makeSocketDockerApiClient(process.cwd() + "/" + fixture, {
  providerId: "docker", env: {}, remediation: "general",
  socketAccessRemediation: "access", unreachableRemediation: "unreachable",
}, { env: {} });
const result = await Effect.runPromise(Effect.result(client.info));
assert.equal(result._tag, "Failure");
const statusFailure = result.failure;
const diagnosis = diagnosePrimaryProvider({
  provider: { id: "docker", platform: "linux", capabilities: {} },
  status: { state: "running", message: statusFailure.message },
  statusProbe: "failure", statusFailure,
});
assert.equal(diagnosis.statusKnown, false);
assert.equal(diagnosis.runtime.running, false);
assert.equal(diagnosis.check.status, "fail");
assert.equal(diagnosis.check.severity, "error");
assert.equal(diagnosis.check.solutions.length, 1);
console.log(JSON.stringify({
  tag: diagnosis.check.context.failure,
  remediation: diagnosis.check.solutions[0].description,
}));
