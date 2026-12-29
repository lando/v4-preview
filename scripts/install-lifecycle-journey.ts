#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isPathWithin, makeLandoPaths } from "@lando/paths";
import { bounded, writeAcceptanceReport } from "./_acceptance-harness.ts";
import {
  assertLifecycleUninstallRefused,
  lifecycleContentionCommand,
} from "./install-lifecycle-journey-contention.ts";
import { prepareLifecycleDistribution } from "./install-lifecycle-journey-install.ts";
import {
  assertLifecyclePreflight,
  assertLifecycleWindowsMachineAbsent,
} from "./install-lifecycle-journey-preflight.ts";
import {
  LifecycleJourneyError,
  assertLifecycleRemoval,
  runLifecycle,
} from "./install-lifecycle-journey-runner.ts";
import {
  assertLifecycleExecutable,
  buildLifecycleCandidate,
  exerciseLifecycleReplacement,
} from "./install-lifecycle-journey-update.ts";

export type LifecycleOptions = {
  readonly binary: string;
  readonly workDir: string;
  readonly report: string;
  readonly provider: "lando" | "docker";
};

export const runInstallLifecycleJourney = async (options: LifecycleOptions) => {
  const workDir = resolve(options.workDir);
  const source = await realpath(options.binary);
  const checkout = await realpath(resolve(import.meta.dirname, ".."));
  if (isPathWithin(checkout, workDir)) {
    throw new LifecycleJourneyError("--work-dir must be outside the checkout.");
  }
  await mkdir(workDir, { mode: 0o700 });
  if (isPathWithin(checkout, await realpath(workDir))) {
    throw new LifecycleJourneyError("--work-dir resolves inside the checkout.");
  }
  const paths = makeLandoPaths({
    userConfRoot: join(workDir, "conf"),
    userDataRoot: join(workDir, "data"),
    userCacheRoot: join(workDir, "cache"),
    systemPluginRoot: join(workDir, "system-plugins"),
    sources: { user: false, env: false },
  });
  const windows = process.platform === "win32";
  const installDir = join(workDir, "installed");
  const installed = join(installDir, windows ? "lando.exe" : "lando");
  const appDir = join(workDir, "app");
  const home = join(workDir, "home");
  await Promise.all([appDir, home, join(workDir, "xdg-run")].map((path) => mkdir(path, { mode: 0o700 })));
  const name = `lifecycle-${crypto.randomUUID().slice(0, 12)}`;
  const landofile = `name: ${name}
provider: ${options.provider}
services:
  web:
    type: compose
    image: docker.io/library/nginx:1.30-alpine
    appMount: false
    readiness: { kind: http, url: "http://127.0.0.1/" }
`;
  await writeFile(join(appDir, ".lando.yml"), landofile);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("LANDO_")),
    ),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    ...(windows ? { USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local") } : {}),
    PATH: `${installDir}${delimiter}${process.env.PATH ?? ""}`,
    LANDO_USER_CONF_ROOT: paths.roots.userConfRoot,
    LANDO_USER_DATA_ROOT: paths.roots.userDataRoot,
    LANDO_USER_CACHE_ROOT: paths.roots.userCacheRoot,
    LANDO_SYSTEM_PLUGIN_ROOT: paths.roots.systemPluginRoot,
    LANDO_PROVIDER: options.provider,
    LANDO_RENDERER: "plain",
    LANDO_CONFIG__TELEMETRY__ENABLED: "0",
    ...(process.env.LANDO_RUNTIME_BUNDLE_MANIFEST
      ? { LANDO_RUNTIME_BUNDLE_MANIFEST: process.env.LANDO_RUNTIME_BUNDLE_MANIFEST }
      : {}),
    ...(!windows && options.provider === "lando" ? { XDG_RUNTIME_DIR: join(workDir, "xdg-run") } : {}),
  };
  const commands: {
    readonly id: string;
    readonly argv: readonly string[];
    readonly exitCode: number;
    readonly signal: NodeJS.Signals | number | null;
    readonly stdout: string;
    readonly stderr: string;
  }[] = [];
  const command = async (
    id: string,
    argv: readonly string[],
    options: {
      readonly context?: { readonly env: NodeJS.ProcessEnv; readonly cwd: string } | undefined;
      readonly expected?: "killed" | undefined;
    } = {},
  ) => {
    const proc = Bun.spawn({
      cmd: [...argv],
      ...(options.context ?? { env, cwd: appDir }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20 * 60 * 1000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const signal = proc.signalCode;
    commands.push({ id, argv, exitCode, signal, stdout: bounded(stdout), stderr: bounded(stderr) });
    // Windows hard termination reports exit 1 rather than a POSIX signal.
    const killed = signal === "SIGKILL" || (windows && exitCode === 1 && stderr === "");
    if (options.expected === "killed" ? !killed : exitCode !== 0) {
      throw new LifecycleJourneyError(`${id} exited ${signal ?? exitCode}: ${bounded(stderr)}`);
    }
    return stdout;
  };
  const result = await runLifecycle({
    preflight: () =>
      assertLifecyclePreflight(
        (id, argv, context) => command(id, argv, { context }),
        { source, provider: options.provider },
        { env, cwd: appDir },
      ),
    install: async () => {
      const version = (await command("distribution-version", [source, "--version"])).trim();
      const distribution = await prepareLifecycleDistribution(source, workDir, version);
      await command("installer", distribution.argv, {
        context: { cwd: appDir, env: { ...env, ...distribution.env, LANDO_INSTALL_DIR: installDir } },
      });
      assertLifecycleExecutable(paths.installRecordFile, installed, distribution.sha256);
    },
    replace: async () => {
      const initialVersion = (await command("installed-version", [installed, "--version"])).trim();
      const build = await buildLifecycleCandidate(
        (id, argv) => command(id, argv, { context: { cwd: checkout, env: process.env } }),
        workDir,
        initialVersion,
      );
      await exerciseLifecycleReplacement(
        (id, argv, expected) => command(id, argv, { expected }),
        { installed, recordFile: paths.installRecordFile },
        build,
      );
    },
    contention: async () => {
      await mkdir(paths.roots.userConfRoot, { recursive: true, mode: 0o700 });
      const argv = lifecycleContentionCommand(installed);
      assertLifecycleUninstallRefused(await command("uninstall-in-use", argv));
    },
    setup: async () => {
      await command("setup", [
        installed,
        "setup",
        "--yes",
        "--no-interactive",
        `--provider=${options.provider}`,
        "--skip-proxy",
        "--skip-install-ca",
        "--skip-shell-integration",
        "--skip-file-sync",
      ]);
    },
    start: async () => {
      await command("start", [installed, "start"]);
    },
    functional: async () => {
      const body = await command("http-in-container", [
        installed,
        "exec",
        "web",
        "--",
        "wget",
        "-qO-",
        "http://127.0.0.1",
      ]);
      if (!body.includes("Welcome to nginx!"))
        throw new LifecycleJourneyError("Running nginx did not serve its expected HTTP page.");
    },
    destroy: async () => {
      await command("destroy", [installed, "destroy", "--yes"]);
    },
    uninstall: async () => {
      if (!existsSync(installed))
        throw new LifecycleJourneyError("Installer did not publish the executable; uninstall could not run.");
      await command("uninstall", [installed, "uninstall", "--yes", "--purge"]);
    },
    removal: async () => {
      await assertLifecycleRemoval(
        [installed, paths.roots.userDataRoot, join(installDir, ".lando-install")],
        windows ? 30_000 : 0,
      );
      if (windows)
        assertLifecycleWindowsMachineAbsent(
          await command("windows-machine-removal", ["wsl.exe", "--list", "--quiet"]),
        );
    },
  });
  const report = {
    schemaVersion: 1,
    id: "install-lifecycle-journey",
    platform: process.platform,
    provider: options.provider,
    appName: name,
    workDir,
    source,
    installed,
    updateSource:
      "Locally compiled candidate supplied at the replacement boundary; no remote update manifest.",
    ...result,
    commands,
  };
  await writeAcceptanceReport(options.report, report, result.classification);
  return report;
};

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      binary: { type: "string" },
      "work-dir": { type: "string" },
      report: { type: "string" },
      provider: { type: "string", default: "lando" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: bun scripts/install-lifecycle-journey.ts --binary <compiled-path> --work-dir <fresh-external-directory> --report <path> [--provider=lando|docker]\nRequires LANDO_LIFECYCLE_FRESH_RUNNER=1 on a dedicated fresh host/runtime; preflight rejects existing host-global Lando integration and resources. The bootstrapped checkout builds a second, newer candidate after installation.",
    );
  } else {
    if (
      !values.binary ||
      !values["work-dir"] ||
      !values.report ||
      (values.provider !== "lando" && values.provider !== "docker")
    ) {
      throw new LifecycleJourneyError(
        "Require --binary, --work-dir, --report, and --provider=lando|docker; see --help.",
      );
    }
    await runInstallLifecycleJourney({
      binary: resolve(values.binary),
      workDir: resolve(values["work-dir"]),
      report: resolve(values.report),
      provider: values.provider,
    });
  }
}
