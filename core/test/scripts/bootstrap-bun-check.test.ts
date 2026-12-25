import { expect, test } from "bun:test";
import { checkBunVersion } from "../../../scripts/bootstrap-bun-check.ts";

test.each([
  ["1.4.5", "ok"],
  ["1.4.5-debug", "ok"],
  ["1.4.6", "warning"],
  ["1.4.6-canary.3+a7733435c", "warning"],
  ["1.4.5-canary.1", "warning"],
  ["1.4.4", "failed"],
  ["1.4.4-debug", "failed"],
] as const)("Bun %s against pin 1.4.5 and floor >=1.4.5 is %s", (running, status) => {
  expect(checkBunVersion(running, "1.4.5", ">=1.4.5").status).toBe(status);
});

test("a Bun below the floor names the install command for the pin", () => {
  expect(checkBunVersion("1.4.3", "1.4.5", ">=1.4.5")).toMatchObject({
    status: "failed",
    next: 'curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.5"',
  });
});
