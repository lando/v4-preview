import type { BindOutcome, EngineVerdict } from "./port-acquisition.ts";
import type { ProbedAcquisition } from "./port-acquisition-helpers.ts";
import type { AcquisitionState } from "./port-acquisition-record.ts";
import type { PublishEngine } from "./proxy-types.ts";

export const samePublishEngine = (
  recorded: AcquisitionState["engine"],
  current: PublishEngine | undefined,
): boolean =>
  recorded !== undefined &&
  current !== undefined &&
  recorded.providerId === current.providerId &&
  recorded.fingerprint === current.fingerprint;

const verdictBind = (reason: EngineVerdict): BindOutcome => {
  switch (reason) {
    case "permission-denied":
      return { kind: "EACCES", code: "EACCES" };
    case "occupied":
      return { kind: "EADDRINUSE", code: "EADDRINUSE" };
    case "unknown":
      return { kind: "other-error" };
  }
};

export const applyEngineVerdicts = (
  probed: ProbedAcquisition,
  verdicts: ReadonlyMap<number, EngineVerdict>,
  engineMayBind: boolean,
) => {
  const speculative = new Set<number>();
  const adjust = (binds: Readonly<Record<number, BindOutcome>>): Readonly<Record<number, BindOutcome>> =>
    Object.fromEntries(
      Object.entries(binds).map(([key, bind]) => {
        const port = Number(key);
        const verdict = verdicts.get(port);
        if (verdict !== undefined) return [key, verdictBind(verdict)];
        if (engineMayBind && bind.kind === "EACCES") {
          speculative.add(port);
          return [key, { kind: "success" }];
        }
        return [key, bind];
      }),
    );
  return {
    probed: { ...probed, httpBinds: adjust(probed.httpBinds), httpsBinds: adjust(probed.httpsBinds) },
    speculative,
  };
};
