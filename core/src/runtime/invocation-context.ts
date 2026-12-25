import type {
  ObserveProjectApprovalWrite,
  ProjectApprovalRootPin,
} from "@lando/engine/project-approval/authorize";
import type { BatchPhase } from "@lando/managed-file/batch";
import type { ColdConfigSnapshot } from "@lando/paths";
import type { RendererIO } from "@lando/renderer/io";
import { createStdioRendererIO } from "@lando/renderer/io";
import type { LandoEvent, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, type Layer } from "effect";

export type AuthoringPhase = "kit-payload" | "kit-materialization" | "kit-readback" | BatchPhase;

export type AuthoringEvidence =
  | { readonly phase: AuthoringPhase; readonly kind: "start" }
  | { readonly phase: AuthoringPhase; readonly kind: "elapsed"; readonly elapsedMs: number }
  | {
      readonly phase: "kit-payload";
      readonly kind: "payload";
      readonly payload: "files" | "archive";
      readonly count: number;
    }
  | { readonly phase: "kit-readback"; readonly kind: "count"; readonly count: number };

/** Host-owned resources for one CLI invocation. */
export interface CliInvocationContext {
  readonly coldConfig?: ColdConfigSnapshot;
  readonly cwd: string;
  readonly explicitlyTrustedProjectRoot?: string;
  readonly projectApprovalRootPin?: NonNullable<typeof ProjectApprovalRootPin.Service>;
  readonly observeProjectApprovalWrite?: ObserveProjectApprovalWrite;
  readonly reserveProjectApprovalPrompt?: () => boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly io: RendererIO;
  /**
   * A config `set --value-file -` value whose stdin read the dispatcher
   * started before bootstrap (see `startConfigStdinCapture`); the command
   * spec awaits it instead of attaching a reader after plugin bootstrap.
   * Rejects with the same tagged errors the late read would fail with.
   */
  readonly configStdinValue?: Promise<string>;
  readonly setExitCode: (code: number) => void;
  readonly providerRegistry?: Layer.Layer<RuntimeProviderRegistry>;
  readonly serviceLayers?: ReadonlyArray<Layer.Layer<never, unknown>>;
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
