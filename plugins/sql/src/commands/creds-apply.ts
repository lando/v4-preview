import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import {
  DatabaseCredentialConvergence,
  DatabaseCredentialConvergenceResult,
  InteractionService,
  Renderer,
  UserAppResolver,
} from "@lando/sdk/services";
import { type UiDocument, type UiKvItem, type UiListItem, uiCallout, uiVerdict } from "@lando/sdk/ui";
import { Effect } from "effect";
import { readAdminPassword } from "../admin-password.ts";

const buildCredsApplyDocument = (result: DatabaseCredentialConvergenceResult): UiDocument => {
  if (result.outcome === "already-matched") {
    return uiVerdict({
      title: "Database credentials matched",
      tone: "ok",
      variant: "compact",
      subtitle: result.service,
      notes: ["Database credentials already match the Landofile."],
    });
  }
  const preview = result.outcome === "planned";
  const kv: UiKvItem[] = [{ label: "Service", value: result.service }];
  const diff = result.changedMembers.map((member) => ({
    kind: "change" as const,
    path: member,
    after: preview ? "would update" : "updated",
  }));
  const notes: UiListItem[] = [];
  if (result.databaseCreation !== undefined) {
    notes.push(
      `${preview ? "Would create" : "Created"} the empty database ${result.databaseCreation.database}. Existing data stays where it is.`,
    );
  }
  if (result.adminAdoption === true) {
    notes.push(`${preview ? "Would install" : "Installed"} the Lando-managed database administrator.`);
  }
  if (diff.length === 0 && notes.length === 0) {
    notes.push(`${preview ? "Would add" : "Added"} access to the test databases of ${result.service}.`);
  }
  const nextSteps: string[] = [];
  if (preview) nextSteps.push(`lando db:creds:apply --service ${result.service} --yes`);
  if (result.next !== undefined) nextSteps.push(result.next);
  return uiVerdict({
    title: preview
      ? `Database credentials preview · ${result.service}`
      : `Repaired database credentials · ${result.service}`,
    tone: preview ? "info" : "ok",
    ...(preview
      ? {
          callout: uiCallout("Dry run — no credentials were changed.", {
            tone: "warn",
            title: "Preview",
          }),
        }
      : {}),
    diff,
    kv,
    ...(notes.length === 0 ? {} : { notes }),
    ...(nextSteps.length === 0 ? {} : { nextSteps }),
  });
};

export const spec = {
  id: "db:creds:apply",
  namespace: "db",
  bootstrap: "app",
  summary: "Preview or repair credentials for a running database service.",
  flags: {
    service: { type: "string", description: "Target database service." },
    yes: { type: "boolean", default: false, description: "Apply the previewed changes." },
    "admin-user": { type: "string", description: "Existing PostgreSQL or MongoDB administrator login." },
  },
  args: {
    adminPasswordSource: {
      type: "string",
      options: ["-"],
      stdio: "stdin",
      description: "Fallback database administrator password source.",
    },
  },
  resultSchema: DatabaseCredentialConvergenceResult,
  run: Effect.fn("Sql.reconcileDatabaseCredentials")(function* (input) {
    const resolver = yield* UserAppResolver;
    const { context } = yield* resolver.current;
    const convergence = yield* DatabaseCredentialConvergence;
    const interaction = yield* InteractionService;
    const service = typeof input.flags.service === "string" ? input.flags.service : undefined;
    const adminUser = typeof input.flags["admin-user"] === "string" ? input.flags["admin-user"] : undefined;
    return yield* convergence.reconcile({
      root: context.appRoot,
      apply: input.flags.yes === true,
      ...(service === undefined ? {} : { service }),
      ...(adminUser === undefined ? {} : { adminUser }),
      readPassword: readAdminPassword(input).pipe(
        Effect.provideService(InteractionService, interaction),
        Effect.scoped,
      ),
    });
  }),
  render: Effect.fnUntraced(function* ({ result }) {
    const renderer = yield* Renderer;
    yield* renderer.output.document(buildCredsApplyDocument(result));
  }),
} as const satisfies ExecutableCommandSpec<DatabaseCredentialConvergenceResult>;
