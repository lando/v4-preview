import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drupalLocalLauncher } from "../src/services/drupal-local-launcher.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const resolvedUrl = "https://site.lndo.site:4444";
const callbackResponse = JSON.stringify({ ok: true, result: { targets: [{ url: resolvedUrl }] } });
const envPair = (drush: string, drupal: string, args: ReadonlyArray<string>) =>
  [`DRUSH=${drush}`, `DRUPAL=${drupal}`, ...args.map((arg) => `ARG=${arg}`), ""].join("\n");

const runDrupalTool = async (input: {
  readonly tool?: "drush" | "dr";
  readonly args: ReadonlyArray<string>;
  readonly uri?: string;
  readonly drupalUri?: string;
  readonly callback?: "success" | "failure" | "invalid" | "multiline";
  readonly missing?: boolean;
  readonly drExists?: boolean;
  readonly drushStub?: "proxy" | "direct";
}) => {
  const root = await mkdtemp(join(tmpdir(), "lando-drush-uri-"));
  roots.push(root);
  await mkdir(join(root, "vendor", "bin"), { recursive: true });
  const cwd = join(root, "web", "modules");
  await mkdir(cwd, { recursive: true });
  const lando = join(root, "lando");
  const php = join(root, "php");
  const tool = input.tool ?? "drush";
  const binary = join(root, "vendor", "bin", tool);
  await writeFile(
    lando,
    `#!/bin/sh
: > "$0.called"
[ "$#" -eq 3 ] && [ "$1" = app:open ] && [ "$2" = --print ] && [ "$3" = --format=json ] || exit 8
if [ "$TEST_LANDO_CALLBACK" = failure ]; then exit 7; fi
if [ "$TEST_LANDO_CALLBACK" = invalid ]; then printf '%s\\n' '{"ok":false}'; exit 0; fi
if [ "$TEST_LANDO_CALLBACK" = multiline ]; then printf '%s\\n' '{"ok":true,"result":{"targets":[{"url":"https://site.lndo.site:4444 extra"}]}}'; exit 0; fi
printf '%s\\n' '${callbackResponse}'
`,
  );
  // Exercise the real parser where PHP is available; otherwise simulate its subprocess contract.
  if (!Bun.which("php")) {
    await writeFile(
      php,
      `#!/bin/sh
[ "$1" = -r ] || exit 9
case "$(cat)" in
  '${callbackResponse}') printf '%s' '${resolvedUrl}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
  }
  const stubScript =
    "#!/usr/bin/env sh\necho 'Instead of calling drush, call dr. See https://weitzman.github.io/blog/drush-15' >&2\nexit 1\n";
  const toolScript =
    '#!/bin/sh\nprintf "DRUSH=%s\\n" "${DRUSH_OPTIONS_URI-unset}"\nprintf "DRUPAL=%s\\n" "${DRUPAL_URI-unset}"\nprintf "ARG=%s\\n" "$@"\n';
  const composerProxy = `#!/usr/bin/env sh
dir=$(cd "\${0%[/\\\\]*}" > /dev/null; cd '../drush/drush' && pwd)
"\${dir}/drush" "$@"
`;
  if (input.drushStub === "proxy") {
    const packageDir = join(root, "vendor", "drush", "drush");
    await mkdir(packageDir, { recursive: true });
    const packageBin = join(packageDir, "drush");
    await writeFile(binary, composerProxy);
    await writeFile(packageBin, stubScript);
    await chmod(packageBin, 0o755);
  } else {
    await writeFile(binary, input.drushStub === "direct" ? stubScript : toolScript);
  }
  await chmod(lando, 0o755);
  await chmod(binary, input.missing ? 0o644 : 0o755);
  if (input.drExists === true) {
    const dr = join(root, "vendor", "bin", "dr");
    await writeFile(dr, toolScript);
    await chmod(dr, 0o755);
  }
  const env: Record<string, string> = {
    ...process.env,
    PATH: `${root}:${process.env.PATH ?? ""}`,
    LANDO_APP_ROOT: root,
    LANDO_WEBROOT: join(root, "web"),
    TEST_LANDO_CALLBACK: input.callback ?? "success",
  };
  Reflect.deleteProperty(env, "DRUSH_OPTIONS_URI");
  Reflect.deleteProperty(env, "DRUPAL_URI");
  if (input.uri !== undefined) env.DRUSH_OPTIONS_URI = input.uri;
  if (input.drupalUri !== undefined) env.DRUPAL_URI = input.drupalUri;
  const proc = Bun.spawn([...drupalLocalLauncher(), tool, ...input.args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode, callbackInvoked: await Bun.file(`${lando}.called`).exists() };
};

const runDrush = (input: Omit<Parameters<typeof runDrupalTool>[0], "tool">) =>
  runDrupalTool({ ...input, tool: "drush" });

(process.platform === "win32" ? describe.skip : describe)("Drupal launcher URI", () => {
  test.each(["drush", "dr"] as const)(
    "%s runs from a subdirectory with the callback HTTPS URL in both environment variables and unchanged argv",
    async (tool) => {
      const result = await runDrupalTool({ tool, args: ["user:login", "--no-browser"] });
      expect(result).toEqual({
        stdout: envPair(resolvedUrl, resolvedUrl, ["user:login", "--no-browser"]),
        stderr: "",
        exitCode: 0,
        callbackInvoked: true,
      });
    },
  );

  test("resolves the app URL when -l only appears after --", async () => {
    const result = await runDrush({ args: ["php:eval", "--", "-l", "https://explicit.example"] });
    expect(result).toEqual({
      stdout: envPair(resolvedUrl, resolvedUrl, ["php:eval", "--", "-l", "https://explicit.example"]),
      stderr: "",
      exitCode: 0,
      callbackInvoked: true,
    });
  });

  test("resolves the app URL when dr --url only appears after --", async () => {
    const args = ["list", "--", "--url=https://explicit.example"];
    const result = await runDrupalTool({ tool: "dr", args });
    expect(result).toEqual({
      stdout: envPair(resolvedUrl, resolvedUrl, args),
      stderr: "",
      exitCode: 0,
      callbackInvoked: true,
    });
  });

  test("preserves an explicit DRUSH_OPTIONS_URI, copies it to DRUPAL_URI, and skips the callback", async () => {
    const result = await runDrush({
      args: ["status"],
      uri: "https://custom.example:9443",
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: envPair("https://custom.example:9443", "https://custom.example:9443", ["status"]),
      stderr: "",
      exitCode: 0,
      callbackInvoked: false,
    });
  });

  test("copies a user-set DRUPAL_URI onto DRUSH_OPTIONS_URI for drush without calling the callback", async () => {
    const result = await runDrush({
      args: ["status"],
      drupalUri: "https://custom.example:9443",
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: envPair("https://custom.example:9443", "https://custom.example:9443", ["status"]),
      stderr: "",
      exitCode: 0,
      callbackInvoked: false,
    });
  });

  test("copies a user-set DRUPAL_URI onto DRUSH_OPTIONS_URI for dr without calling the callback", async () => {
    const result = await runDrupalTool({
      tool: "dr",
      args: ["status"],
      drupalUri: "https://custom.example:9443",
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: envPair("https://custom.example:9443", "https://custom.example:9443", ["status"]),
      stderr: "",
      exitCode: 0,
      callbackInvoked: false,
    });
  });

  test("preserves both user-set URI variables without calling the callback", async () => {
    const result = await runDrush({
      args: ["status"],
      uri: "https://drush.example:9443",
      drupalUri: "https://drupal.example:8443",
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: envPair("https://drush.example:9443", "https://drupal.example:8443", ["status"]),
      stderr: "",
      exitCode: 0,
      callbackInvoked: false,
    });
  });

  test.each(
    [
      ["--uri=https://explicit.example"],
      ["--uri", "https://explicit.example"],
      ["-l", "https://explicit.example"],
    ].map((options) => ({ options })),
  )(
    "preserves an explicit Drush --uri/-l option %p without calling the callback",
    async ({ options: uriOptions }) => {
      const args = ["user:login", ...uriOptions];
      const result = await runDrush({ args, callback: "failure" });
      expect(result).toEqual({
        stdout: envPair("unset", "unset", args),
        stderr: "",
        exitCode: 0,
        callbackInvoked: false,
      });
    },
  );

  test.each(
    [["--url=https://explicit.example"], ["--url", "https://explicit.example"]].map((options) => ({
      options,
    })),
  )(
    "preserves an explicit dr --url option %p without calling the callback",
    async ({ options: urlOptions }) => {
      const args = ["list", ...urlOptions];
      const result = await runDrupalTool({ tool: "dr", args, callback: "failure" });
      expect(result).toEqual({
        stdout: envPair("unset", "unset", args),
        stderr: "",
        exitCode: 0,
        callbackInvoked: false,
      });
    },
  );

  test("injects the app URL when drush is passed --url", async () => {
    const args = ["status", "--url=https://explicit.example"];
    const result = await runDrush({ args });
    expect(result).toEqual({
      stdout: envPair(resolvedUrl, resolvedUrl, args),
      stderr: "",
      exitCode: 0,
      callbackInvoked: true,
    });
  });

  test("injects the app URL when dr is passed --uri", async () => {
    const args = ["list", "--uri=https://explicit.example"];
    const result = await runDrupalTool({ tool: "dr", args });
    expect(result).toEqual({
      stdout: envPair(resolvedUrl, resolvedUrl, args),
      stderr: "",
      exitCode: 0,
      callbackInvoked: true,
    });
  });

  test("injects the app URL when drush is passed attached -lhttps", async () => {
    const args = ["status", "-lhttps://explicit.example"];
    const result = await runDrush({ args });
    expect(result).toEqual({
      stdout: envPair(resolvedUrl, resolvedUrl, args),
      stderr: "",
      exitCode: 0,
      callbackInvoked: true,
    });
  });

  test("gives the site install hint before attempting URI resolution", async () => {
    const result = await runDrush({ args: ["status"], missing: true, callback: "failure" });
    expect(result).toEqual({
      stdout: "",
      stderr: "vendor/bin/drush is not installed. Run lando composer require drush/drush.\n",
      exitCode: 1,
      callbackInvoked: false,
    });
  });

  test("hints at the Drupal core CLI when vendor/bin/dr exists and drush is missing", async () => {
    const result = await runDrush({
      args: ["status"],
      missing: true,
      drExists: true,
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: "",
      stderr:
        "vendor/bin/drush is not installed. Run lando composer require drush/drush, or lando dr for the Drupal core CLI.\n",
      exitCode: 1,
      callbackInvoked: false,
    });
  });

  test("hints that dr needs Drupal 11.4 or newer when vendor/bin/dr is missing", async () => {
    const result = await runDrupalTool({
      tool: "dr",
      args: ["status"],
      missing: true,
      callback: "failure",
    });
    expect(result).toEqual({
      stdout: "",
      stderr: "vendor/bin/dr is not installed. dr needs Drupal 11.4 or newer.\n",
      exitCode: 1,
      callbackInvoked: false,
    });
  });

  test("fails clearly instead of letting Drush print a default login URL", async () => {
    const result = await runDrush({ args: ["user:login"], callback: "failure" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Could not resolve this app URL for drush.");
  });

  test("names dr when URL resolution fails for the Drupal core CLI", async () => {
    const result = await runDrupalTool({ tool: "dr", args: ["list"], callback: "failure" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Could not resolve this app URL for dr.");
  });

  test("rejects whitespace-bearing callback output", async () => {
    const result = await runDrush({ args: ["user:login"], callback: "multiline" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("invalid app URL for drush");
  });

  test("rejects a callback response that is not an app URL", async () => {
    const result = await runDrush({ args: ["user:login"], callback: "invalid" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("invalid app URL for drush");
  });

  test("hints at lando dr when Composer-proxied vendor/bin/drush is the Drush 15 stub", async () => {
    const result = await runDrush({ args: ["status"], drushStub: "proxy", callback: "failure" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "Drush 15 runs its commands through Drupal core's dr. Run lando dr instead, with --url in place of --uri or -l.",
    );
    expect(result.stderr).toContain("Instead of calling drush, call dr");
    expect(result.callbackInvoked).toBe(false);
  });

  test.each([{}, { uri: "https://custom.example:9443" }])(
    "hints at lando dr for a non-proxy Drush 15 stub with URI overrides %p",
    async (overrides) => {
      const result = await runDrush({
        ...overrides,
        args: ["status"],
        drushStub: "direct",
        callback: "failure",
      });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        "Drush 15 runs its commands through Drupal core's dr. Run lando dr instead, with --url in place of --uri or -l.",
      );
      expect(result.stderr).toContain("Instead of calling drush, call dr");
      expect(result.callbackInvoked).toBe(false);
    },
  );
});
