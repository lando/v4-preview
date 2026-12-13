import {
  ManagedFileConflictDetectedEvent,
  ManagedFileSkippedEvent,
  PostManagedFileWriteEvent,
  PreManagedFileWriteEvent,
} from "@lando/sdk/events";
import { type ManagedFile, type ManagedFileAction, PortablePath } from "@lando/sdk/schema";
import type { EventService, LandoEvent } from "@lando/sdk/services";
import { type Context, DateTime, Effect, Option } from "effect";

export interface ManagedFileEvents {
  readonly redactText: (text: string) => string;
  readonly publish: (event: LandoEvent) => Effect.Effect<void>;
}

const safeText = (events: ManagedFileEvents | undefined, text: string): string =>
  events === undefined ? text : events.redactText(text);

const emitManagedEvent = (events: ManagedFileEvents | undefined, event: LandoEvent): Effect.Effect<void> =>
  events === undefined ? Effect.void : events.publish(event);

export const emitWriteEvent = (input: {
  readonly events: ManagedFileEvents | undefined;
  readonly tag: "pre-managed-file-write" | "post-managed-file-write";
  readonly mf: ManagedFile;
  readonly action: ManagedFileAction;
  readonly byteLength: number;
  readonly backedUp?: boolean;
}): Effect.Effect<void> =>
  input.events === undefined
    ? Effect.void
    : DateTime.now.pipe(
        Effect.flatMap((timestamp) => {
          const backupSuffix = !input.backedUp
            ? ""
            : input.tag === "pre-managed-file-write"
              ? " [prior content will be backed up]"
              : " [prior content backed up]";
          const base = {
            path: PortablePath.make(safeText(input.events, input.mf.path)),
            owner: safeText(input.events, input.mf.owner),
            action: input.action,
            summary: safeText(
              input.events,
              `${input.action} (${input.mf.mode}/${input.mf.format}, ${input.byteLength} bytes)${backupSuffix}`,
            ),
            timestamp,
          };
          const event =
            input.tag === "pre-managed-file-write"
              ? PreManagedFileWriteEvent.make({ _tag: input.tag, eventName: input.tag, ...base })
              : PostManagedFileWriteEvent.make({ _tag: input.tag, eventName: input.tag, ...base });
          return emitManagedEvent(input.events, event);
        }),
      );

export const emitNoticeEvent = (input: {
  readonly events: ManagedFileEvents | undefined;
  readonly tag: "managed-file-conflict-detected" | "managed-file-skipped";
  readonly mf: ManagedFile;
  readonly action: ManagedFileAction;
  readonly detail: string;
}): Effect.Effect<void> =>
  input.events === undefined
    ? Effect.void
    : DateTime.now.pipe(
        Effect.flatMap((timestamp) => {
          const base = {
            path: PortablePath.make(safeText(input.events, input.mf.path)),
            owner: safeText(input.events, input.mf.owner),
            action: input.action,
            summary: safeText(input.events, `${input.detail} (${input.mf.mode}/${input.mf.format})`),
            timestamp,
          };
          const event =
            input.tag === "managed-file-conflict-detected"
              ? ManagedFileConflictDetectedEvent.make({ _tag: input.tag, eventName: input.tag, ...base })
              : ManagedFileSkippedEvent.make({ _tag: input.tag, eventName: input.tag, ...base });
          return emitManagedEvent(input.events, event);
        }),
      );

export const makeManagedFileEvents = (
  eventService: Option.Option<Context.Service.Shape<typeof EventService>>,
  redactText: (text: string) => string,
): ManagedFileEvents => ({
  redactText,
  publish: Option.match(eventService, {
    onNone: () => () => Effect.void,
    onSome:
      (service) =>
      (event): Effect.Effect<void> =>
        service.publish(event).pipe(Effect.catchCause(() => Effect.void)),
  }),
});
