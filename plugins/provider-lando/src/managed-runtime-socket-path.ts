import {
  MANAGED_SOCKET_PATH_MAX_BYTES,
  managedSocketPathByteLength,
} from "@lando/container-runtime/podman/managed-invocation";
import { runtimeLayoutPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import { hostPlatformFamily } from "@lando/sdk/schema";
import { Effect } from "effect";

export const MANAGED_SOCKET_DATA_ROOT_SUFFIX = "/runtime/run/podman.sock";

/** Longest UTF-8 data-root length that still fits the 107-byte Unix socket cap. */
export const managedSocketMaxDataRootBytes =
  MANAGED_SOCKET_PATH_MAX_BYTES - managedSocketPathByteLength(MANAGED_SOCKET_DATA_ROOT_SUFFIX);

export const managedSocketPathForDataRoot = (userDataRoot: string): string =>
  runtimeLayoutPaths(userDataRoot, "linux").providerSocketPath;

export const managedSocketPathOverLimitRemediation = (
  maxDataRootBytes: number = managedSocketMaxDataRootBytes,
): string =>
  `Set LANDO_USER_DATA_ROOT to a path of at most ${maxDataRootBytes} bytes, then rerun the command.`;

export const managedSocketPathInvalidCharsRemediation = (
  maxDataRootBytes: number = managedSocketMaxDataRootBytes,
): string =>
  `Set LANDO_USER_DATA_ROOT to a path without ?, :, NUL, or line breaks (at most ${maxDataRootBytes} bytes), then rerun the command.`;

interface ManagedSocketPathInput {
  readonly socketPath: string;
  readonly providerId?: string;
  readonly operation?: string;
}

interface ManagedSocketPathInvalidCharsInput extends ManagedSocketPathInput {
  readonly invalidCharacters: ReadonlyArray<string>;
}

// `?` splits Podman's SQLite URI parser; `:` splits POSIX PATH/LD_LIBRARY_PATH; NUL/LF/CR break env/TOML/cmdline.
const FORBIDDEN_PATH_CHAR_LABELS = new Map<number, string>([
  [0x3f, "?"],
  [0x3a, ":"],
  [0x00, "NUL"],
  [0x0a, "LF"],
  [0x0d, "CR"],
]);

export const findInvalidManagedSocketPathCharacters = (socketPath: string): ReadonlyArray<string> => {
  const invalid = new Set<string>();
  for (let i = 0; i < socketPath.length; i += 1) {
    const label = FORBIDDEN_PATH_CHAR_LABELS.get(socketPath.charCodeAt(i));
    if (label !== undefined) invalid.add(label);
  }
  return [...invalid];
};

export const managedSocketPathInvalidCharsError = (
  input: ManagedSocketPathInvalidCharsInput,
): ProviderUnavailableError => {
  const invalidCharacters = [...input.invalidCharacters];
  return new ProviderUnavailableError({
    providerId: input.providerId ?? "lando",
    operation: input.operation ?? "setup",
    message: `The managed Podman data-root path contains unsupported character(s) (${invalidCharacters.join(", ")}) that break rootless Podman or POSIX PATH resolution.`,
    remediation: managedSocketPathInvalidCharsRemediation(),
    details: {
      socketPath: input.socketPath,
      invalidCharacters,
    },
  });
};

export const managedSocketPathOverLimitError = (input: ManagedSocketPathInput): ProviderUnavailableError => {
  const bytes = managedSocketPathByteLength(input.socketPath);
  return new ProviderUnavailableError({
    providerId: input.providerId ?? "lando",
    operation: input.operation ?? "setup",
    message: `The managed Podman socket path is ${bytes} bytes, exceeding the Linux Unix socket limit of ${MANAGED_SOCKET_PATH_MAX_BYTES} bytes.`,
    remediation: managedSocketPathOverLimitRemediation(),
    details: {
      socketPath: input.socketPath,
      bytes,
      limit: MANAGED_SOCKET_PATH_MAX_BYTES,
      maxDataRootBytes: managedSocketMaxDataRootBytes,
    },
  });
};

export const validateManagedSocketPathLength = (
  socketPath: string,
  options: Omit<ManagedSocketPathInput, "socketPath"> = {},
): ProviderUnavailableError | undefined => {
  if (managedSocketPathByteLength(socketPath) <= MANAGED_SOCKET_PATH_MAX_BYTES) return undefined;
  return managedSocketPathOverLimitError({ socketPath, ...options });
};

export const validateManagedSocketPath = (
  socketPath: string,
  options: Omit<ManagedSocketPathInput, "socketPath"> = {},
): ProviderUnavailableError | undefined => {
  const invalidCharacters = findInvalidManagedSocketPathCharacters(socketPath);
  if (invalidCharacters.length > 0) {
    return managedSocketPathInvalidCharsError({ socketPath, invalidCharacters, ...options });
  }
  return validateManagedSocketPathLength(socketPath, options);
};

export const makeManagedRuntimeSocketPathCheck = (): PluginDoctorCheckContribution => ({
  id: "managed-runtime-socket-path",
  run: (input) => {
    // Managed Linux/WSL only; machine-backed platforms use a pipe or connection name.
    if (input.providerId !== "lando" || hostPlatformFamily(input.platform) !== "linux")
      return Effect.succeed([]);
    if (input.userDataRoot === undefined) return Effect.succeed([]);

    const socketPath = managedSocketPathForDataRoot(input.userDataRoot);
    const invalidCharacters = findInvalidManagedSocketPathCharacters(socketPath);
    const error =
      invalidCharacters.length > 0
        ? managedSocketPathInvalidCharsError({ socketPath, invalidCharacters })
        : validateManagedSocketPathLength(socketPath);
    if (error === undefined) return Effect.succeed([]);

    const report = {
      name: "managed-runtime-socket-path",
      status: "fail",
      severity: "error",
      runtimeStatus: error.message,
      context:
        invalidCharacters.length > 0
          ? { socketPath, invalidCharacters: invalidCharacters.join(", ") }
          : {
              socketPath,
              bytes: String(managedSocketPathByteLength(socketPath)),
              limit: String(MANAGED_SOCKET_PATH_MAX_BYTES),
              maxDataRootBytes: String(managedSocketMaxDataRootBytes),
            },
      solutions: [{ kind: "manual", description: error.remediation }],
    } satisfies PluginDoctorReport;

    return Effect.succeed([report]);
  },
});
