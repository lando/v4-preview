import { win32 } from "node:path";
import { Context, Effect, Layer } from "effect";
import {
  InheritedDirectoryAclError,
  type PrivateFileAccessSpawn,
  childProcessPrivateFileAccessSpawn,
  makePrivateFileAccessWorker,
  privateFileAclExecutable,
} from "./private-file-worker.ts";

/**
 * Restricts a file or directory to the current user. On Windows a directory's rule is inherited, so
 * whatever is created in it is private to the same user and stays usable. `"directory"` also refuses a
 * path that is not a directory and, when verifying, one whose rule is not inherited.
 */
export type OwnerOnlyFileAccess = (path: string, kind?: "directory") => Promise<void>;

export interface PrivateFileAccess {
  readonly enforce: OwnerOnlyFileAccess;
  readonly verify: OwnerOnlyFileAccess;
}

export interface PrivateFileAccessOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: PrivateFileAccessSpawn;
  readonly executableExists?: (path: string) => boolean;
}

export class PrivateFileAccessError extends Error {
  readonly path: string;
  readonly reason: "failed" | "timeout";

  constructor(path: string, cause?: unknown) {
    super(`Failed to verify private file access: ${path}`, cause === undefined ? undefined : { cause });
    this.name = "PrivateFileAccessError";
    this.path = path;
    this.reason = cause instanceof DOMException && cause.name === "TimeoutError" ? "timeout" : "failed";
  }
}

/** A directory with the token's user or default owner and only inherited rules. It is not private yet. */
export class InheritedDirectoryAccessError extends PrivateFileAccessError {}

export class PrivateFileAccessService extends Context.Service<PrivateFileAccessService, PrivateFileAccess>()(
  "@lando/state-store/PrivateFileAccess",
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      return PrivateFileAccessService.of(yield* acquirePrivateFileAccess({}));
    }),
  );

  static layerWithOptions(options: PrivateFileAccessOptions = {}): Layer.Layer<PrivateFileAccessService> {
    return Layer.effect(
      PrivateFileAccessService,
      Effect.gen(function* () {
        const service = yield* acquirePrivateFileAccess(options);
        return PrivateFileAccessService.of(service);
      }),
    );
  }
}

type ClosablePrivateFileAccess = PrivateFileAccess & { readonly close: () => Promise<void> };

const unavailableAccess = (): ClosablePrivateFileAccess => ({
  enforce: async (path: string) => {
    throw new PrivateFileAccessError(path);
  },
  verify: async (path: string) => {
    throw new PrivateFileAccessError(path);
  },
  close: async () => undefined,
});

const acquirePrivateFileAccess = (options: PrivateFileAccessOptions) =>
  Effect.acquireRelease(
    Effect.sync((): ClosablePrivateFileAccess => {
      const platform = options.platform ?? process.platform;
      if (platform !== "win32") {
        return {
          enforce: async () => undefined,
          verify: async () => undefined,
          close: async () => undefined,
        };
      }
      const env = options.env ?? process.env;
      const systemRoot = env.SystemRoot ?? env.WINDIR;
      if (systemRoot === undefined || !win32.isAbsolute(systemRoot)) return unavailableAccess();
      const powershellPath = privateFileAclExecutable(
        { systemRoot, env, arch: options.arch ?? process.arch, platform },
        options.executableExists,
      );
      if (powershellPath === undefined) return unavailableAccess();
      const worker = makePrivateFileAccessWorker({
        systemRoot,
        env,
        spawn: options.spawn ?? childProcessPrivateFileAccessSpawn,
        powershellPath,
      });
      return {
        enforce: async (path, kind) => {
          try {
            await worker.enforce(path, kind);
          } catch (cause) {
            throw new PrivateFileAccessError(path, cause);
          }
        },
        verify: async (path, kind) => {
          try {
            await worker.verify(path, kind);
          } catch (cause) {
            if (cause instanceof InheritedDirectoryAclError) throw new InheritedDirectoryAccessError(path);
            throw new PrivateFileAccessError(path, cause);
          }
        },
        close: worker.close,
      };
    }),
    (service) => Effect.promise(() => service.close()),
  );
