export const ENTRYPOINTS = {
  http: ["web", "web-published"],
  https: ["websecure", "websecure-published"],
} as const;

export const entryPointsYaml = (scheme: "http" | "https"): string => `[${ENTRYPOINTS[scheme].join(", ")}]`;

export type PublishedListener =
  | { readonly kind: "served"; readonly port: number }
  | { readonly kind: "parked"; readonly port: number };

export interface RouterEntrypointLayout {
  readonly published: {
    readonly http: PublishedListener;
    readonly https: PublishedListener;
  };
  readonly management: number;
}

const DEFAULT_MANAGEMENT_PORT = 8080;

const claimNextFree = (claimed: Set<number>): number => {
  let port = DEFAULT_MANAGEMENT_PORT;
  while (claimed.has(port)) port++;
  claimed.add(port);
  return port;
};

/**
 * Derive every listener port the Traefik process binds from the ports its URLs carry.
 * Two entrypoints on one port make Traefik exit at startup, so every port is allocated
 * from a single claimed set; listeners whose advertised port is already held are parked
 * on container loopback where no other container can reach them.
 */
export const routerEntrypointLayout = (advertised: {
  readonly http: number;
  readonly https: number;
}): RouterEntrypointLayout => {
  const claimed = new Set<number>([80, 443]);
  const httpServed = !claimed.has(advertised.http);
  if (httpServed) claimed.add(advertised.http);
  const httpsServed = !claimed.has(advertised.https);
  if (httpsServed) claimed.add(advertised.https);
  const management = claimNextFree(claimed);
  const http: PublishedListener = httpServed
    ? { kind: "served", port: advertised.http }
    : { kind: "parked", port: claimNextFree(claimed) };
  const https: PublishedListener = httpsServed
    ? { kind: "served", port: advertised.https }
    : { kind: "parked", port: claimNextFree(claimed) };
  return { published: { http, https }, management };
};

export const listenerAddress = (listener: PublishedListener): string => {
  switch (listener.kind) {
    case "served":
      return `:${listener.port}`;
    case "parked":
      return `127.0.0.1:${listener.port}`;
    default: {
      const exhaustive: never = listener;
      return exhaustive;
    }
  }
};
