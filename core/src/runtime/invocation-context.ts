import type { ProjectApprovalPrompt, ProjectApprovalRootPin } from "@lando/engine/project-approval/authorize";
import type { PendingApprovals } from "@lando/engine/project-approval/store";
import type { ColdConfigSnapshot } from "@lando/paths";
import type { RendererIO } from "@lando/renderer/io";
import { createStdioRendererIO } from "@lando/renderer/io";
import type { CommandInputValidationError, CommandStdioError } from "@lando/sdk/errors";
import type { LandoEvent, RuntimeProviderRegistry } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Context, type Exit, type Layer } from "effect";

export type AuthoringPhase = "kit-payload" | "kit-materialization";

export type AuthoringEvidence =
  | { readonly phase: AuthoringPhase; readonly kind: "start" }
  | { readonly phase: AuthoringPhase; readonly kind: "elapsed"; readonly elapsedMs: number }
  | {
      readonly phase: "kit-payload";
      readonly kind: "payload";
      readonly payload: "files" | "archive";
      readonly count: number;
    };

/** Host-owned resources for one CLI invocation. */
export interface CliInvocationContext {
  readonly coldConfig?: ColdConfigSnapshot;
  readonly cwd: string;
  readonly explicitlyTrustedProjectRoot?: string;
  /** `--trust-project` approves the scratch app this command starts, and saves nothing. */
  readonly trustScratch?: true;
  readonly projectApprovalRootPin?: NonNullable<typeof ProjectApprovalRootPin.Service>;
  /** Holds approvals in memory until routing knows which command they are for. */
  readonly heldProjectApprovals?: PendingApprovals;
  readonly projectApprovalPrompt?: NonNullable<typeof ProjectApprovalPrompt.Service>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: RendererIO;
  /**
   * A config `set --value-file -` value whose stdin read the dispatcher
   * started before bootstrap (see `startConfigStdinCapture`); the command
   * spec awaits it instead of attaching a reader after plugin bootstrap.
   * It settles as an `Exit`, never a rejection, so an aborted capture keeps
   * its interrupt cause instead of collapsing into a generic error the
   * awaiting command could mistake for an unreadable value.
   */
  readonly configStdinValue?: Promise<Exit.Exit<string, CommandInputValidationError | CommandStdioError>>;
  readonly setExitCode: (code: number) => void;
  readonly providerRegistry?: Layer.Layer<RuntimeProviderRegistry>;
  readonly serviceLayers?: ReadonlyArray<Layer.Layer<never, unknown>>;
  readonly privateFileAccess?: PrivateFileAccess;
  readonly observeAuthoring?: (evidence: AuthoringEvidence) => void;
  readonly observeEvent?: (event: LandoEvent) => void;
}

export const processInvocationContext = (): CliInvocationContext => ({
  cwd: process.cwd(),
  env: { ...process.env },
  io: createStdioRendererIO(),
  setExitCode: (code) => {
    process.exitCode = code;
  },
});

export const processInvocationDefaults: CliInvocationContext = {
  get cwd() {
    return process.cwd();
  },
  get env() {
    return process.env;
  },
  get io() {
    return createStdioRendererIO();
  },
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

export const CliInvocation = Context.Reference<CliInvocationContext>("@lando/core/CliInvocation", {
  defaultValue: () => processInvocationDefaults,
});
