import assert from "node:assert/strict";
import { Effect, Schema } from "effect";
import { ConfigService } from "@lando/sdk/services";
import { GlobalConfigSources } from "@lando/engine/services/config";
import { resolveProviderSelection } from "@lando/engine/providers/precedence";
import { CliInvocation } from "../../../core/src/runtime/invocation-context.ts";
import { gatherSelectionInputs, buildSelectionRecord } from "../../../core/src/cli/commands/doctor-selection.ts";
import { providerHeader } from "../../../core/src/cli/commands/doctor-render-metadata.ts";
import { DoctorSelection } from "../../../core/src/cli/commands/doctor-contract.ts";

const cases = [
  {},
  { invocation: "docker", emptyCapture: true },
  { invocation: "docker", captured: "podman", emptyOverride: true },
  { invocation: "podman", captured: "", config: "docker" },
  { flag: "request", config: "actual", registered: "actual" },
  { flag: " \t ", landofile: "\uFEFF", invocation: "\u00a0", config: "  decoded  " },
  { landofile: "podman", invocation: "podman", config: "podman" },
  { flag: "lando", invocation: "lando", config: "docker" },
  { invocation: "docker", disabled: true },
  { invocation: "docker", captured: "podman", overrideEnv: "" },
  { invocation: "docker", disabled: true, overrideEnv: "  custom-v2 " },
  { config: "" },
  { flag: "\u0085example\u0085" },
];
for (const flag of [undefined, "  docker\t"]) {
  for (const landofile of [undefined, "podman"]) {
    for (const config of [undefined, "remote.lab"]) {
      for (const env of [{}, { captured: "lando" }, { disabled: true }, { captured: "", overrideEnv: "other" }]) {
        cases.push({ flag, landofile, config, invocation: "LOCAL", ...env });
      }
    }
  }
}
for (const space of "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff") {
  cases.push({ invocation: space + "dev-α" + space });
}

const sources = new Set();
for (const input of cases) {
  let reader = gatherSelectionInputs({
    flagProviderId: input.flag,
    landofileProviderId: input.landofile,
    env: input.emptyOverride ? {} : input.overrideEnv === undefined ? undefined : { LANDO_PROVIDER: input.overrideEnv },
  }).pipe(
    Effect.provideService(ConfigService, { get(key) {
      assert.equal(key, "defaultProvider");
      return Effect.succeed(input.config);
    } }),
    Effect.provideService(CliInvocation, { env: { LANDO_PROVIDER: input.invocation } }),
  );
  if (input.disabled || input.emptyCapture || input.captured !== undefined) {
    reader = Effect.provideService(reader, GlobalConfigSources, {
      sources: { env: !input.disabled }, env: input.emptyCapture ? {} : { LANDO_PROVIDER: input.captured ?? "ignored" },
    });
  }
  const { inputs } = await Effect.runPromise(reader);
  const selection = buildSelectionRecord(resolveProviderSelection(inputs));
  const { providerId, source } = selection;
  sources.add(source);
  const report = { checks: [], provider: { id: input.registered ?? providerId, kind: "user-installed", selection } };
  const plain = providerHeader(report, "plain").filter(row => row.startsWith("selection"));
  const summary = providerHeader(report, "summary").slice(1);
  const all = providerHeader(report, "all").slice(1);
  const child = Bun.spawnSync([process.argv[2]], { stdin: Buffer.from(JSON.stringify(input)), env: {}, timeout: 5000 });
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert.equal(child.stderr.length, 0);
  const actual = JSON.parse(child.stdout.toString());
  assert.deepEqual(Schema.decodeUnknownSync(DoctorSelection)(actual.selection), selection);
  assert.deepEqual(actual, { selection, plain, summary, all });
}
assert.equal(sources.size, 5);
console.log(`doctor: ${cases.length} selections, ${sources.size} sources, plain/summary/all selection rows matched`);
