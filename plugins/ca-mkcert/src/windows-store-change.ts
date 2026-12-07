import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { type CaError, HostChangeFailedError, HostChangeStaleError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { HostChangeId, type HostChangeStep } from "@lando/sdk/schema";
import {
  EventService,
  type HostChangeApplyError,
  type HostChangeApplyResult,
  type HostChangeProposal,
} from "@lando/sdk/services";
import { DateTime, Effect, Result } from "effect";

import { sha1Hex } from "./host-trust.ts";
import { rootPemProblem, sha256 } from "./system-store-declaration.ts";
import type { makeWindowsTrust } from "./windows-trust.ts";

export const TRUST_WINDOWS_USER_STORE = HostChangeId.make("ca-mkcert:trust-windows-user-store");

type WindowsStoreChangeInput = {
  readonly trust: ReturnType<typeof makeWindowsTrust>;
  /** Read-only lookup; setup may not have provisioned mkcert when the plan is built. */
  readonly caroot: Effect.Effect<string | undefined, CaError>;
  readonly readRoot: (caroot: string) => Effect.Effect<string | undefined, CaError>;
  readonly ensuredRoot: Effect.Effect<{ readonly caroot: string; readonly root: string }, CaError>;
};

type WindowsImportTarget = {
  readonly certutil: string;
  readonly powershell: string;
  readonly windowsFile: string;
  readonly linuxFile: string;
};

const failed = (message: string, remediation: string) =>
  new HostChangeFailedError({ changeId: TRUST_WINDOWS_USER_STORE, message, remediation });

const stale = (reason: string) =>
  new HostChangeStaleError({
    changeId: TRUST_WINDOWS_USER_STORE,
    message: "Lando did not import the local CA because the Windows trust plan is stale.",
    remediation: "Rerun `lando setup` to plan Windows certificate trust again.",
    reason,
  });

const withStagedRoot = <A, E>(path: string, root: string, use: Effect.Effect<A, E>) => {
  const stageFailure = () =>
    failed(
      `Lando could not stage the local CA certificate at ${path}.`,
      "Check access to the Windows temp directory from WSL, then rerun `lando setup`.",
    );
  return Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => open(path, "wx", 0o600), catch: stageFailure }),
    (file) =>
      Effect.tryPromise({
        try: async () => {
          await file.writeFile(root, "utf8");
          await file.close();
        },
        catch: stageFailure,
      }).pipe(Effect.uninterruptible, Effect.andThen(use)),
    (file) =>
      Effect.tryPromise({
        try: async () => {
          try {
            await file.close();
          } finally {
            await rm(path, { force: true });
          }
        },
        catch: () =>
          failed(
            `Lando could not remove the staged public CA certificate at ${path}.`,
            "Remove the staged copy from the Windows temp directory.",
          ),
      }),
  );
};

export const makeWindowsStoreChange = (input: WindowsStoreChangeInput) => {
  const proposal = (target: WindowsImportTarget, plannedRoot: string | undefined): HostChangeProposal => {
    const digest = plannedRoot === undefined ? undefined : sha256(plannedRoot);
    const sha1 = plannedRoot === undefined ? undefined : sha1Hex(plannedRoot);
    const step = {
      id: "import",
      summary: "Import the local CA into the Windows user Root store",
      argv: [target.certutil, "-user", "-addstore", "Root", target.windowsFile],
      privileged: false,
      when: "always",
      timeoutMs: 180_000,
    } as const satisfies HostChangeStep;
    return {
      change: {
        id: TRUST_WINDOWS_USER_STORE,
        owner: "@lando/ca-mkcert",
        stage: "ca",
        summary: step.summary,
        reason:
          "Windows browsers use the Windows Root store, not WSL's Linux stores. Lando stages only the public CA certificate in the Windows temp directory. Windows may ask you to approve the import.",
        consent: "standard",
        persistent: false,
        requirement: "recommended",
        ...(digest === undefined ? {} : { details: { sha256: digest } }),
        steps: [step],
        undo: {
          _tag: "none",
          detail: `Lando does not remove this shared trust entry. To remove it yourself, run \`certutil -user -delstore Root ${sha1 ?? "<SHA-1 of the local CA>"}\` in Windows PowerShell.`,
        },
      },
      apply: Effect.fnUntraced(function* (steps): Effect.fn.Return<
        HostChangeApplyResult,
        HostChangeApplyError
      > {
        const { caroot, root } = yield* input.ensuredRoot.pipe(
          mapFailures((error) => failed(error.message, error.remediation)),
        );
        const actualDigest = sha256(root);
        if (digest !== undefined && actualDigest !== digest) {
          return yield* Effect.fail(
            stale("the local CA certificate differs from the one setup planned with"),
          );
        }
        const problem = rootPemProblem(root);
        if (problem !== undefined) {
          return yield* Effect.fail(
            failed(
              `Lando will not trust the local CA in ${caroot} because ${problem}.`,
              `Move ${caroot} aside so \`lando setup\` creates a new local CA.`,
            ),
          );
        }
        const before = yield* input.trust.probe(target.powershell, root);
        switch (before.state) {
          case "trusted":
            return { changed: false };
          case "unknown":
            return yield* Effect.fail(stale(before.detail));
          case "missing":
            if (!(yield* input.trust.hasDesktop(target.powershell))) {
              return yield* Effect.fail(
                stale("Windows has no desktop session that can approve the Security Warning"),
              );
            }
            break;
          default: {
            const exhaustive: never = before;
            return exhaustive;
          }
        }
        const imported = yield* withStagedRoot(
          target.linuxFile,
          root,
          Effect.gen(function* () {
            const events = yield* Effect.serviceOption(EventService);
            if (events._tag === "Some") {
              yield* events.value
                .publish(
                  MessageInfoEvent.make({
                    body: "Windows may show a Security Warning. Setup waits for your answer; --yes cannot answer it.",
                    timestamp: yield* DateTime.now,
                  }),
                )
                .pipe(Effect.ignore);
            }
            return yield* steps.run(step.id);
          }),
        );
        if (imported.exitCode !== 0) {
          return yield* Effect.fail(
            new HostChangeFailedError({
              changeId: TRUST_WINDOWS_USER_STORE,
              stepId: step.id,
              message: "Windows did not import the local CA into its user Root store.",
              remediation: yield* input.trust.remediation(caroot),
              exitCode: imported.exitCode,
              stderr: imported.stderr,
            }),
          );
        }
        const after = yield* input.trust.probe(target.powershell, root);
        if (after.state !== "trusted") {
          return yield* Effect.fail(
            failed(
              "certutil.exe reported success, but Lando could not verify the local CA in the Windows Root store.",
              yield* input.trust.remediation(caroot),
            ),
          );
        }
        return { changed: true, facts: { sha256: actualDigest } };
      }),
    };
  };

  const plan = Effect.fnUntraced(function* (): Effect.fn.Return<ReadonlyArray<HostChangeProposal>> {
    const located = yield* input.trust.locate;
    if (located === undefined || located.certutil === null || located.powershell === null) return [];
    const read = yield* Effect.result(
      Effect.flatMap(input.caroot, (caroot) =>
        caroot === undefined ? Effect.succeed(undefined) : input.readRoot(caroot),
      ),
    );
    if (Result.isFailure(read)) return [];
    const root = read.success;
    if (root !== undefined && (yield* input.trust.probe(located.powershell, root)).state !== "missing") {
      return [];
    }
    if (!(yield* input.trust.hasDesktop(located.powershell))) return [];
    const directory = yield* input.trust.tempDirectory;
    if (directory === undefined) return [];
    const name = `lando-local-ca-${randomUUID()}.pem`;
    return [
      proposal(
        {
          certutil: located.certutil,
          powershell: located.powershell,
          windowsFile: win32.join(directory.windows, name),
          linuxFile: join(directory.linux, name),
        },
        root,
      ),
    ];
  });

  return { plan };
};
