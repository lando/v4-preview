import type {
  SqlCredentialApplyError,
  SqlCredentialFailureKind,
  SqlCredentialMember,
} from "@lando/sdk/errors";
import type { DatabaseClientCheckState, DatabaseConnection, ServiceName } from "@lando/sdk/schema";
import type { Effect } from "effect";

export interface ClientRequest {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string;
  /**
   * Runs a shell helper or batch instead of one client session. Its exit status proves nothing
   * about a login, so it never counts as a database answer.
   */
  readonly helper?: true;
}

export interface ClientResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly state: DatabaseClientCheckState;
}

export interface AdminCredential {
  readonly user: string;
  readonly password: string;
  readonly explicit?: boolean;
}

export interface CredentialStep {
  readonly members: readonly SqlCredentialMember[];
  readonly request: ClientRequest;
}

export interface AdapterContext {
  readonly family: DatabaseConnection["family"];
  readonly port: number;
  readonly host: string;
  readonly desired: {
    readonly user: string;
    readonly database: string;
    readonly password: string;
    readonly rootPassword?: string;
  };
  readonly applied: {
    readonly user: string;
    readonly password?: string;
    readonly rootPassword?: string;
  };
  readonly service: ServiceName;
  readonly run: (request: ClientRequest) => Effect.Effect<ClientResult, SqlCredentialApplyError>;
  readonly failure: (
    message: string,
    exitCode?: number,
    kind?: SqlCredentialFailureKind,
  ) => SqlCredentialApplyError;
}

/** Which identity an observation proves for its own login: the Lando-owned or another administrator. */
export type AdminProof = "managed" | "administrator";

/** The read-only facts one catalog observation gathers as the selected administrator. */
export interface ObservationRequest {
  /** Prove the observing login's identity and privilege as part of the observation. */
  readonly proof?: AdminProof;
  /** Prove the reserved administrator absent and return the write that adopts this credential. */
  readonly adopt?: AdminCredential;
  /** Report the other user databases when the delta creates the requested one. */
  readonly siblings?: boolean;
}

export interface CatalogFacts {
  readonly delta: readonly CredentialStep[];
  readonly adoption?: ClientRequest;
  readonly siblings?: readonly string[];
}

export type CatalogObservation =
  | { readonly kind: "unproven" }
  | ({ readonly kind: "observed" } & CatalogFacts);

export interface CredentialAdapter {
  readonly managed?: {
    readonly prove: (candidate: AdminCredential) => Effect.Effect<boolean, SqlCredentialApplyError>;
  };
  readonly admin: (
    candidate: AdminCredential,
  ) => Effect.Effect<"accepted" | "rejected" | "insufficient-privilege", SqlCredentialApplyError>;
  readonly observe: (
    admin: AdminCredential,
    request: ObservationRequest,
  ) => Effect.Effect<CatalogObservation, SqlCredentialApplyError>;
  /** Observe after the writes; a database still recovering is observed again, never written. */
  readonly verify: (
    admin: AdminCredential,
    proof: AdminProof,
  ) => Effect.Effect<CatalogObservation, SqlCredentialApplyError>;
}
