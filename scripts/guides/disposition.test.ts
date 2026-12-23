import { expect, test } from "bun:test";
import { type GuideHost, scenarioDisposition } from "./disposition.ts";
import { parseGuideScenarioAst } from "./parser.ts";

const skipOn = (platforms: readonly string[], host: GuideHost) => {
  const guide = parseGuideScenarioAst(
    "docs/guides/sample.mdx",
    `---
id: sample
provider: test
---

<Guide>
  <Scenario id="main" platforms={${JSON.stringify(platforms)}}>
    <Step name="run"><Run command="lando version" /></Step>
  </Scenario>
</Guide>
`,
  );
  const [scenario] = guide.scenarios;
  if (scenario === undefined) throw new Error("The sample guide has no scenario.");
  return scenarioDisposition(guide, scenario, undefined, host).skip;
};

test.each<[readonly string[], GuideHost]>([
  [["linux-x64"], { platform: "linux", arch: "x64" }],
  [["linux-x64"], { platform: "wsl", arch: "x64" }],
  [["wsl-arm64"], { platform: "wsl", arch: "arm64" }],
  [["linux"], { platform: "linux", arch: "x64" }],
  [["linux"], { platform: "linux", arch: "arm64" }],
  [["linux"], { platform: "wsl", arch: "arm64" }],
  [["darwin", "linux-arm64"], { platform: "linux", arch: "arm64" }],
])("platforms %j run on %j", (platforms, host) => {
  expect(skipOn(platforms, host)).toBeUndefined();
});

test.each<[readonly string[], GuideHost, string]>([
  [["linux-x64"], { platform: "linux", arch: "arm64" }, "linux-arm64"],
  [["linux-x64"], { platform: "wsl", arch: "arm64" }, "wsl-arm64"],
  [["linux-x64"], { platform: "darwin", arch: "x64" }, "darwin-x64"],
  [["wsl-x64"], { platform: "linux", arch: "x64" }, "linux-x64"],
])("platforms %j skip on %j and name the host", (platforms, host, name) => {
  expect(skipOn(platforms, host)).toEqual({
    kind: "platform",
    reason: `skipped on ${name}: requires platform [${platforms.join(",")}]`,
  });
});
