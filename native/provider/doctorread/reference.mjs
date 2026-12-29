// Compiled upstream oracle. All inputs are synthetic and this entry point has no socket code.
import assert from "node:assert/strict";
import { NoProviderInstalledError, ProviderUnavailableError } from "@lando/sdk/errors";
import { diagnosePrimaryProvider, providerUnavailableCheck } from "../../../core/src/cli/commands/doctor-provider.ts";
import { doctorCompletion, makeDoctorReport } from "../../../core/src/cli/commands/doctor-report-model.ts";

import { doctorSelfCheck } from "../../../core/src/cli/commands/doctor-self.ts";

function result(check, extra) {
  const report = makeDoctorReport({ checks: [{ section: "provider", ...check }], skipped: [] });
  return { check: report.checks[0], summary: report.summary, completion: doctorCompletion(report), ...extra };
}

const missing = providerUnavailableCheck({
  providerId: "absent", platform: "linux",
  cause: new NoProviderInstalledError({ message: "Runtime provider absent is not installed." }),
  redact: value => value,
});
assert.equal(missing.context.failure, "NoProviderInstalledError");
const cases = { missing: result(missing) };
const fixtureFailure = new ProviderUnavailableError({
  providerId: "docker", operation: "getStatus", message: "docker daemon unavailable",
  remediation: "Start Docker Desktop and retry.",
});
for (const [name, state, statusProbe, statusFailure, message] of [
  ["ready", "running", undefined, undefined, "ready"],
  ["failed", "running", "failure", fixtureFailure, fixtureFailure.message],
  ["deadline", "running", "timeout"],
  ["idle", "idle"],
]) {
  const { check, runtime, runtimeMessage, statusKnown } = diagnosePrimaryProvider({
    provider: { id: name === "idle" ? "lando" : "docker", platform: "linux", capabilities: {} },
    status: { state, message }, statusProbe, statusFailure,
  });
  assert.equal(runtime.running, name === "ready");
  assert.equal(statusKnown, name === "ready" || name === "idle");
  cases[name] = result(check, { runtime, runtimeMessage, statusKnown });
  if (name === "deadline") {
    const self = doctorSelfCheck({
      section: "provider", probe: "provider-status", reason: "timeout",
      message: "Section did not complete within 100ms and was abandoned.",
      context: { budgetMs: "100" },
    });
    const report = makeDoctorReport({ checks: [{ section: "provider", ...check }, self], skipped: [] });
    assert.equal(report.summary.selfFailed, 1);
    assert.deepEqual(doctorCompletion(report), { ok: false, exitCode: 1 });
    cases.fullDeadlineCompletion = doctorCompletion(report);
  }
}
console.log(JSON.stringify(cases));
