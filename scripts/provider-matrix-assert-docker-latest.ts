import * as Schema from "effect/Schema";
import { DOCKER_LATEST_ASSERTED_CHECK_IDS } from "./provider-matrix-plan.ts";

const LatestCheckReport = Schema.Struct({
  checks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      outcome: Schema.String,
      evidence: Schema.Struct({ stderr: Schema.String }),
    }),
  ),
});

class DockerLatestCheckError extends Error {
  constructor(id: string, outcome: string) {
    super(`${id} did not report a passing test (${outcome})`);
    this.name = "DockerLatestCheckError";
  }
}

const report = Schema.decodeUnknownSync(LatestCheckReport)(
  await Bun.file("provider-matrix-reports/docker-engine-linux-latest.json").json(),
);
for (const id of DOCKER_LATEST_ASSERTED_CHECK_IDS) {
  const check = report.checks.find((entry) => entry.id === id);
  if (check?.outcome !== "passed" || !/^\s*[1-9]\d* pass\s*$/mu.test(Bun.stripANSI(check.evidence.stderr))) {
    throw new DockerLatestCheckError(id, check?.outcome ?? "missing");
  }
}
