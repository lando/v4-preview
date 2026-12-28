import { expect, test } from "bun:test";
import { managedSilentRemediation } from "../src/provider-context.ts";

const advice = (platform: "linux" | "wsl" | "darwin" | "win32", podmanBin: string) =>
  managedSilentRemediation({ platform, podmanBin, machineName: "lando" });

test.each(["linux", "wsl"] as const)("on %s a stuck runtime is restarted by setup alone", (platform) => {
  expect(advice(platform, "/data/runtime/bin/podman")).toContain("`lando setup`");
  expect(advice(platform, "/data/runtime/bin/podman")).not.toContain("machine stop");
});

test.each([
  ["darwin", "/data/runtime/bin/podman", "`/data/runtime/bin/podman machine stop lando`"],
  ["darwin", "/My Data/bin/podman", '`"/My Data/bin/podman" machine stop lando`'],
  ["win32", "C:\\Data\\podman.exe", "`C:\\Data\\podman.exe machine stop lando`"],
  ["win32", "C:/My Data/bin/podman.exe", '`& "C:/My Data/bin/podman.exe" machine stop lando` in PowerShell'],
] as const)("on %s the running machine is stopped before setup starts it", (platform, bin, command) => {
  const text = advice(platform, bin);
  expect(text).toContain(command);
  expect(text.indexOf(command)).toBeLessThan(text.indexOf("`lando setup`"));
});
