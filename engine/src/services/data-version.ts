import type { ServicePlan } from "@lando/sdk/schema";

/**
 * Drops version checks for a server whose data is not on the contract's mount. Nothing else about how
 * the service starts matters: whatever its command or image, the server opens the data mounted there.
 */
export const finalizeDataVersion = <S extends Pick<ServicePlan, "dataVersion" | "environment">>(
  service: S,
): S => {
  const { dataVersion, environment } = service;
  if (
    dataVersion?.series === undefined ||
    environment.PGDATA === undefined ||
    environment.PGDATA === dataVersion.target
  )
    return service;
  const { series: _series, ...contract } = dataVersion;
  return { ...service, dataVersion: contract };
};
