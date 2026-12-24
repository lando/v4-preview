#!/usr/bin/env bun
/**
 * Compiled CLI entry point. Keep this shell limited to fast paths and handing
 * control to `@lando/core/cli`.
 *
 * Compiled builds cannot dynamically import arbitrary paths, so bundled
 * plugins enter through the generated static table while user plugins load
 * from disk. The dispatcher owns signal handling and Effect interruption.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureHostProxyNoProxy } from "@lando/engine/subsystems/host-proxy/proxy-bypass";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import {
  type ColdConfigSnapshot,
  type PathInputs,
  acquireColdConfig,
  resolveLandoRoots,
  updateHandoffDir,
} from "@lando/paths";

import { isHelpColorMode } from "../src/cli/help-style";
import { hasDiagnosticFlag, landoControlRole } from "../src/cli/lando-flags";
import { installProcessLifecycle } from "../src/cli/process-lifecycle";
import { runWithProcessSignalReraise } from "../src/cli/process-signals";
import { cliUserArgv } from "../src/cli/user-argv";
import {
  derivedCodegenMessage,
  isModuleResolveError,
  isStaleGeneratedModuleError,
  missingDerivedCodegen,
  staleGeneratedCodegenMessage,
} from "./derived-codegen.ts";
import { preservedSymlinksMessage } from "./preserve-symlinks.ts";
import { sudoInvocationMessage, systemSudoInvocationHost } from "./sudo-invocation.ts";
import { isRootRefusal, sudoGuardRoots } from "./sudo-roots.ts";

ensureHostProxyNoProxy("127.0.0.1");
ensureHostProxyNoProxy("localhost");

const argv = cliUserArgv(Bun.argv);
const hasDiagnosticOverride = (tokens: ReadonlyArray<string>, env: NodeJS.ProcessEnv): boolean => {
  if (hasDiagnosticFlag(tokens)) return true;
  const level = env.LANDO_LOG_LEVEL;
  if (level !== undefined && level !== "" && level !== "none") return true;
  // An unsupported LANDO_COLOR must fail through the dispatcher's selection error.
  const color = env.LANDO_COLOR;
  return color !== undefined && color !== "" && !isHelpColorMode(color);
};

const writeLine = async (destination: "stdout" | "stderr", text: string): Promise<void> => {
  const { writeStdioLine } = await import("@lando/renderer/native-stdio");
  writeStdioLine(destination, text);
};
const isCompiledEntry = Bun.isStandaloneExecutable;

const deferredReceiptRoots = (inputs: PathInputs) => {
  try {
    const roots = resolveLandoRoots(inputs, ["userDataRoot"]);
    return existsSync(updateHandoffDir(roots.userDataRoot)) ? roots : undefined;
  } catch (error) {
    if (isRootRefusal(error)) return undefined; // Leave receipts alone until config is repaired.
    throw error;
  }
};

const main = async (): Promise<void> => {
  const preservedSymlinks = isCompiledEntry
    ? undefined
    : preservedSymlinksMessage(process.env, process.execArgv);
  if (preservedSymlinks !== undefined) {
    await writeLine("stderr", preservedSymlinks);
    process.exit(1);
  }
  if (argv[0] === "__internal:repair-root-ownership") {
    await installProcessLifecycle();
    const { runRepairCli } = await import("@lando/engine/host/root-ownership-repair-cli");
    const { guardedWrite } = await import("@lando/renderer/native-stdio");
    process.exitCode = runRepairCli(argv.slice(1), (line) => {
      guardedWrite("stdout", process.stdout, line);
    });
    return;
  }
  if (argv[0] === "__internal:repair-root-privacy") {
    await installProcessLifecycle();
    const { runRootPrivacyCli } = await import("@lando/engine/host/root-privacy-repair");
    const { guardedWrite } = await import("@lando/renderer/native-stdio");
    process.exitCode = runRootPrivacyCli(argv.slice(1), (line) => {
      guardedWrite("stdout", process.stdout, line);
    });
    return;
  }
  let captured: ColdConfigSnapshot | undefined;
  const capturedEnv = { ...process.env };
  const config = () => (captured ??= acquireColdConfig({ env: capturedEnv }).coldConfig);
  const sudoInvocation = sudoInvocationMessage(
    systemSudoInvocationHost(() => sudoGuardRoots(capturedEnv, config())),
  );
  if (sudoInvocation !== undefined) {
    await writeLine("stderr", sudoInvocation);
    process.exit(1);
  }
  await installProcessLifecycle();
  if (argv[0] === "__internal:host-proxy-worker") {
    await import("../src/runtime/engine-composition");
    const { runHostProxyWorkerProcess } = await import("../src/cli/host-proxy/worker-runtime");
    await runHostProxyWorkerProcess();
    return;
  }
  if (argv[0] === "__internal:plugin-command-inputs") {
    await import("../src/runtime/bundled-plugins");
    const { runPluginCommandInputsWorker } = await import("../src/cli/plugin-command-inputs-worker");
    await runPluginCommandInputsWorker(argv[1], argv[2]);
    // The caller waits for this process, and a loaded plugin may hold a timer or socket open.
    process.exit(0);
  }
  if (
    argv[0] === "--lando-update-replacement" &&
    argv.length === 3 &&
    argv[1] !== undefined &&
    argv[2] !== undefined
  ) {
    const { runWindowsReplacementProcess } = await import("@lando/engine/operations/update");
    const Effect = await import("effect/Effect");
    process.exitCode = (await Effect.runPromise(runWindowsReplacementProcess(argv[1], argv[2]))) ? 0 : 1;
    return;
  }
  // Every Tab press runs this: it answers before anything that could print, start Effect, or read the
  // completed words as Lando's own arguments.
  if (argv[0] === "__internal:complete") {
    const { answerCompletion } = await import("../src/cli/completion/entry");
    const outcome = await answerCompletion(argv.slice(1), {
      cwd: process.cwd(),
      env: capturedEnv,
      coldConfig: config(),
    });
    await (outcome.exitCode === 0
      ? writeLine("stdout", outcome.stdout)
      : writeLine("stderr", outcome.stderr));
    process.exitCode = outcome.exitCode;
    return;
  }
  await runWithProcessSignalReraise(async (state) => {
    const coldConfig = config();
    const inputs = { env: capturedEnv, coldConfig };
    const receiptRoots = deferredReceiptRoots(inputs);
    if (receiptRoots !== undefined) {
      const { surfaceDeferredUpdateReceipts } = await import("../src/cli/update-receipts.ts");
      if (await surfaceDeferredUpdateReceipts(argv, receiptRoots, inputs)) return;
    }
    // Freeze host entry once: cold diagnostic gate, discovery, and runCli share this snapshot.
    // Full CliInvocation (IO) is assembled only on the dispatcher path so cold paths stay Effect-free.
    const capturedCwd = process.cwd();
    // Only these alias forms can be remapped by commandAliases; multi-token
    // registered paths such as `recipes list` stay on the cold path in-app.
    const completionRequest =
      (argv[0] === "completion" || argv[0] === "meta:completion") &&
      (argv.length === 1 || (argv.length === 2 && argv[1]?.startsWith("-") === false));
    const appSensitiveAlias =
      (completionRequest && argv[0] === "completion") ||
      (argv.length === 1 &&
        (["version", "shellenv", "recipes"].includes(argv[0] ?? "") ||
          landoControlRole(argv[0] ?? "") === "help"));
    const discovery = {
      cwd: capturedCwd,
      resolver: makeAppDiscoveryResolver(undefined, undefined, inputs),
    };
    const hasAppContext = async (): Promise<boolean> => {
      try {
        return (await discovery.resolver.resolve(discovery.cwd)).kind === "found";
      } catch (error) {
        if (isRootRefusal(error)) return argv[0] !== "version" && landoControlRole(argv[0] ?? "") !== "help";
        throw error;
      }
    };
    const appAliasContext = appSensitiveAlias && (await hasAppContext());
    // Outside an app the global alias policy still decides these tokens. Dispatch reuses this one
    // read; canonical ids and control flags never consult it.
    const configGlobals =
      appSensitiveAlias && !appAliasContext
        ? await (await import("../src/cli/config-cli-globals")).readConfigCliGlobals(capturedEnv, coldConfig)
        : undefined;
    const globalAliases = configGlobals?.commandAliases;
    const aliasRunsBuiltIn = async (alias: string, commandId: string): Promise<boolean> => {
      if (appAliasContext || argv[0] !== alias) return false;
      if (globalAliases === undefined) return true;
      const { builtInCommandNamespace } = await import("../src/cli/built-in-command-facts");
      const owner = builtInCommandNamespace(globalAliases).lookup(alias);
      return owner.kind === "command" && owner.owner.id === commandId;
    };
    const coldPathAllowed = !hasDiagnosticOverride(argv, capturedEnv);

    // Every text form of the version command prints the bare embedded version.
    const versionRequest =
      argv.length === 1 &&
      (landoControlRole(argv[0] ?? "") === "version" ||
        argv[0] === "meta:version" ||
        (await aliasRunsBuiltIn("version", "meta:version")));

    if (coldPathAllowed && versionRequest) {
      const { displayVersion } = await import("@lando/engine/version");
      await writeLine("stdout", displayVersion());
      return;
    }

    if (
      coldPathAllowed &&
      argv.length === 1 &&
      (argv[0] === "meta:shellenv" || (await aliasRunsBuiltIn("shellenv", "meta:shellenv")))
    ) {
      const { defaultShellenvShell, renderShellenv } = await import("../src/cli/commands/shellenv");
      try {
        await writeLine(
          "stdout",
          renderShellenv(
            defaultShellenvShell(process.platform, capturedEnv),
            resolveLandoRoots(inputs, ["userDataRoot"]).userDataRoot,
          ),
        );
        return;
      } catch (error) {
        if (!isRootRefusal(error)) throw error;
        // Dispatch failures through the command's tagged error channel.
      }
    }

    if (
      coldPathAllowed &&
      completionRequest &&
      (argv[0] === "meta:completion" || (await aliasRunsBuiltIn("completion", "meta:completion")))
    ) {
      const { completionShell } = await import("../src/cli/completion/shells");
      const shell = completionShell(argv[1], process.platform, capturedEnv);
      if (shell !== undefined) {
        const { renderCompletionScript } = await import("../src/cli/completion/adapters");
        await writeLine("stdout", renderCompletionScript(shell));
        return;
      }
      // Dispatch refuses an unsupported shell through the command's tagged error channel.
    }

    if (
      coldPathAllowed &&
      argv.length === 1 &&
      landoControlRole(argv[0] ?? "") === "help" &&
      !appAliasContext
    ) {
      const { rootHelpPage } = await import("../src/cli/cold-help");
      const { renderHelpPage } = await import("../src/cli/help-page");
      const { helpColorMode, shouldStyleHelp } = await import("../src/cli/help-style");
      const isTTY = process.stdout.isTTY === true;
      const styled = shouldStyleHelp({
        isTTY,
        colorMode: helpColorMode(capturedEnv, configGlobals?.color),
        rendererMode: undefined,
      });
      await writeLine(
        "stdout",
        renderHelpPage(rootHelpPage(globalAliases === undefined ? {} : { aliasPolicy: globalAliases }), {
          styled,
          width: isTTY ? process.stdout.columns : undefined,
        }),
      );
      return;
    }

    if (
      coldPathAllowed &&
      ((argv.length === 1 &&
        (argv[0] === "meta:recipes:list" || (await aliasRunsBuiltIn("recipes", "meta:recipes:list")))) ||
        (argv.length === 2 && argv[0] === "recipes" && argv[1] === "list") ||
        (argv.length === 3 && argv[0] === "meta" && argv[1] === "recipes" && argv[2] === "list"))
    ) {
      const { renderColdRecipesList } = await import("../src/cli/cold-help");
      await writeLine("stdout", renderColdRecipesList());
      return;
    }

    // Bun's compiled Windows entry can exit while CLI work waits on a promise
    // with no refed native handle. Keep dispatch alive until it fully settles.
    const keepAlive = setInterval(() => undefined, 60_000);
    try {
      const { runCli } = await import("@lando/core/cli");
      const { processInvocationContext } = await import("../src/runtime/invocation-context");
      if (state.received() !== undefined) return;
      const context = { ...processInvocationContext(), cwd: capturedCwd, env: capturedEnv };
      await runCli({
        argv,
        rootUrl: import.meta.url,
        discovery,
        signal: state.signal,
        context,
        entryConfig: coldConfig,
        ...(configGlobals === undefined ? {} : { configGlobals }),
      });
    } finally {
      clearInterval(keepAlive);
    }
  });
};

main().catch(async (error: unknown) => {
  const { BROKEN_PIPE_EXIT_CODE, isBrokenPipeError } = await import("@lando/renderer/native-stdio");
  if (isBrokenPipeError(error)) process.exit(BROKEN_PIPE_EXIT_CODE);
  if (!isCompiledEntry && isModuleResolveError(error)) {
    const missing = missingDerivedCodegen(join(import.meta.dir, "../.."));
    if (missing.length > 0) {
      await writeLine("stderr", derivedCodegenMessage(missing));
      process.exit(1);
    }
    if (isStaleGeneratedModuleError(error)) {
      await writeLine("stderr", staleGeneratedCodegenMessage(error));
      process.exit(1);
    }
  }
  const { safeOuterFailure } = await import("../src/cli/outer-failure.ts");
  await writeLine("stderr", await safeOuterFailure(error));
  process.exit(1);
});
