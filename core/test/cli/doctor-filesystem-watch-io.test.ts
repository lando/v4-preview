import { expect, test } from "bun:test";
import { access } from "node:fs/promises";
import { basename } from "node:path";
import { Effect, Fiber } from "effect";
import {
  FilesystemWatchIO,
  type WatchNativeIO,
  nativeWatchIO,
} from "../../src/cli/commands/doctor-filesystem-watch-io";

const systemError = (code: string) => Object.assign(new Error("private path"), { code });
const observe = (io: WatchNativeIO, platform = "linux") =>
  FilesystemWatchIO.use((fs) => fs.observe).pipe(Effect.provide(FilesystemWatchIO.layerWith(io, platform)));
const fixture = () => {
  const actions: string[] = [];
  const io: WatchNativeIO = {
    readLimit: async () => "1",
    makeDirectory: async () => {
      actions.push("mkdir");
      return "/unique";
    },
    watchDirectory: () => {
      actions.push("watch");
      return {
        close: () => {
          actions.push("close");
        },
      };
    },
    removeDirectory: async () => {
      actions.push("remove");
    },
  };
  return { io, actions };
};

test("closes the single watcher before removing its directory on success", async () => {
  // Given
  const { io, actions } = fixture();
  // When
  const result = await Effect.runPromise(observe(io));
  // Then
  expect(result.allocation).toEqual({ stage: "complete" });
  expect(actions).toEqual(["mkdir", "watch", "close", "remove"]);
});

test("removes the directory when watch acquisition fails", async () => {
  // Given
  const { io, actions } = fixture();
  // When
  const result = await Effect.runPromise(
    observe({
      ...io,
      watchDirectory: () => {
        throw systemError("ENOSPC");
      },
    }),
  );
  // Then
  expect(result.allocation).toEqual({ stage: "watch", errno: "ENOSPC" });
  expect(actions).toEqual(["mkdir", "remove"]);
});

test("attempts directory removal even if closing the watcher fails", async () => {
  // Given
  const { io, actions } = fixture();
  // When
  const result = await Effect.runPromise(
    observe({
      ...io,
      watchDirectory: () => ({
        close: () => {
          throw systemError("EIO");
        },
      }),
    }),
  );
  // Then
  expect(result).toMatchObject({ allocation: { stage: "cleanup" }, cleanup: "watch-close:EIO" });
  expect(actions).toEqual(["mkdir", "remove"]);
});

test("reports removal failure without hiding an earlier allocation failure", async () => {
  // Given
  const { io } = fixture();
  // When
  const result = await Effect.runPromise(
    observe({
      ...io,
      watchDirectory: () => {
        throw systemError("EMFILE");
      },
      removeDirectory: async () => {
        throw systemError("EACCES");
      },
    }),
  );
  // Then
  expect(result).toMatchObject({
    allocation: { stage: "watch", errno: "EMFILE" },
    cleanup: "directory-remove:EACCES",
  });
});

test("does not report success when directory cleanup fails after allocation", async () => {
  // Given
  const { io } = fixture();
  // When
  const result = await Effect.runPromise(
    observe({
      ...io,
      removeDirectory: async () => {
        throw systemError("EACCES");
      },
    }),
  );
  // Then
  expect(result).toMatchObject({ allocation: { stage: "cleanup" }, cleanup: "directory-remove:EACCES" });
});

test("keeps directory cleanup alive after interruption with the watcher already closed", async () => {
  // Given
  const { io, actions } = fixture();
  const removing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    observe({
      ...io,
      removeDirectory: async () => {
        removing.resolve();
        await release.promise;
        actions.push("remove");
        removed.resolve();
      },
    }),
  );
  await removing.promise;
  // When
  await Effect.runPromise(Fiber.interrupt(fiber));
  release.resolve();
  await removed.promise;
  // Then
  expect(actions).toEqual(["mkdir", "watch", "close", "remove"]);
});

test("cleans a late directory after interruption without allocating a watcher", async () => {
  // Given
  const { io, actions } = fixture();
  const started = Promise.withResolvers<void>();
  const acquired = Promise.withResolvers<string>();
  const removed = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    observe({
      ...io,
      makeDirectory: () => {
        started.resolve();
        return acquired.promise;
      },
      removeDirectory: async () => {
        actions.push("remove");
        removed.resolve();
      },
    }),
  );
  await started.promise;
  // When
  await Effect.runPromise(Fiber.interrupt(fiber));
  acquired.resolve("/late");
  await removed.promise;
  // Then
  expect(actions).toEqual(["remove"]);
});

test("interruption while reading limits prevents subsequent directory acquisition", async () => {
  // Given
  const { io, actions } = fixture();
  const started = Promise.withResolvers<void>();
  const read = Promise.withResolvers<string>();
  let reads = 0;
  const fiber = Effect.runFork(
    observe({
      ...io,
      readLimit: () => {
        reads++;
        started.resolve();
        return read.promise;
      },
    }),
  );
  await started.promise;
  // When
  await Effect.runPromise(Fiber.interrupt(fiber));
  read.resolve("1");
  await read.promise;
  // Then
  expect(reads).toBe(1);
  expect(actions).toEqual([]);
});

test.skipIf(process.platform !== "linux")(
  "native smoke cleans the directory after watch allocation or inotify exhaustion",
  async () => {
    // Given
    let directory = "";
    let acquired = false;
    let closed = false;
    const watchErrors: unknown[] = [];
    const io: WatchNativeIO = {
      ...nativeWatchIO,
      makeDirectory: async () => {
        directory = await nativeWatchIO.makeDirectory();
        return directory;
      },
      watchDirectory: (path, onError) => {
        expect(path).toBe(directory);
        const report = (error: unknown) => {
          watchErrors.push(error);
          onError(error);
        };
        let watcher: ReturnType<typeof nativeWatchIO.watchDirectory>;
        try {
          watcher = nativeWatchIO.watchDirectory(path, report);
          acquired = true;
        } catch (error) {
          watchErrors.push(error);
          throw error;
        }
        return {
          close: () => {
            watcher.close();
            closed = true;
            expect(watcher.listeners("error")).toContain(report);
          },
        };
      },
    };
    // When
    const result = await Effect.runPromise(observe(io));
    // Then
    expect(result.cleanup).toBe("complete");
    expect(closed).toBe(acquired);
    expect(directory).not.toBe("");
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    if (watchErrors.length === 0) {
      expect(acquired).toBe(true);
      expect(result.allocation).toEqual({ stage: "complete" });
    } else {
      expect(watchErrors).toMatchObject([{ code: "ENOSPC" }]);
      expect(result.allocation).toEqual({ stage: "watch", errno: "ENOSPC" });
    }
  },
);

test("classifies a watcher error delivered after close during directory cleanup", async () => {
  const { io, actions } = fixture();
  let emitError: (() => void) | undefined;
  const result = await Effect.runPromise(
    observe({
      ...io,
      watchDirectory: (path, onError) => {
        emitError = () => {
          actions.push("error");
          onError(systemError("ENOSPC"));
        };
        return io.watchDirectory(path, onError);
      },
      removeDirectory: async (path) => {
        await Promise.resolve();
        emitError?.();
        await io.removeDirectory(path);
      },
    }),
  );
  expect(actions).toEqual(["mkdir", "watch", "close", "error", "remove"]);
  expect(result).toMatchObject({ allocation: { stage: "watch", errno: "ENOSPC" }, cleanup: "complete" });
});

test("Windows confirms an exact sentinel event and cleans the file before its directory", async () => {
  const { io, actions } = fixture();
  let onEvent: ((filename: string | null) => void) | undefined;
  const result = await Effect.runPromise(
    observe(
      {
        ...io,
        readLimit: async () => {
          throw new Error("Windows must not read Linux inotify limits");
        },
        watchDirectory: (_path, _onError, callback) => {
          actions.push("watch");
          onEvent = callback;
          return { close: () => actions.push("close") };
        },
        writeProbeFile: async (path) => {
          actions.push("write");
          onEvent?.("unrelated-file");
          onEvent?.(basename(path));
        },
        removeProbeFile: async () => {
          actions.push("remove-file");
        },
      },
      "win32",
    ),
  );
  expect(result).toMatchObject({
    allocation: { stage: "complete" },
    eventDelivery: "confirmed",
    cleanup: "complete",
    limits: {},
  });
  expect(actions).toEqual(["mkdir", "watch", "write", "close", "remove-file", "remove"]);
});

test("Windows reports a missing event and still closes and removes its probe", async () => {
  const { io, actions } = fixture();
  const result = await Effect.runPromise(
    observe(
      {
        ...io,
        writeProbeFile: async () => {
          actions.push("write");
        },
        removeProbeFile: async () => {
          actions.push("remove-file");
        },
      },
      "win32",
    ),
  );
  expect(result).toMatchObject({
    allocation: { stage: "delivery", errno: "ETIMEDOUT" },
    eventDelivery: "missing",
    cleanup: "complete",
  });
  expect(actions).toEqual(["mkdir", "watch", "write", "close", "remove-file", "remove"]);
});

test("Windows reports a native watcher error during delivery and cleans its probe", async () => {
  const { io, actions } = fixture();
  let onError: ((error: unknown) => void) | undefined;
  const result = await Effect.runPromise(
    observe(
      {
        ...io,
        watchDirectory: (_path, callback) => {
          actions.push("watch");
          onError = callback;
          return { close: () => actions.push("close") };
        },
        writeProbeFile: async () => {
          actions.push("write");
          onError?.(systemError("EPERM"));
        },
        removeProbeFile: async () => {
          actions.push("remove-file");
        },
      },
      "win32",
    ),
  );
  expect(result).toMatchObject({
    allocation: { stage: "watch", errno: "EPERM" },
    eventDelivery: "unobserved",
    cleanup: "complete",
  });
  expect(actions).toEqual(["mkdir", "watch", "write", "close", "remove-file", "remove"]);
});

test("Windows cleans a late file after interruption without waiting for event delivery", async () => {
  const { io, actions } = fixture();
  const started = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  const fiber = Effect.runFork(
    observe(
      {
        ...io,
        writeProbeFile: () => {
          actions.push("write");
          started.resolve();
          return written.promise;
        },
        removeProbeFile: async () => {
          actions.push("remove-file");
        },
        removeDirectory: async () => {
          actions.push("remove");
          removed.resolve();
        },
      },
      "win32",
    ),
  );
  await started.promise;
  await Effect.runPromise(Fiber.interrupt(fiber));
  written.resolve();
  await removed.promise;
  expect(actions).toEqual(["mkdir", "watch", "write", "close", "remove-file", "remove"]);
});
