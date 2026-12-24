import type { Schema } from "effect";
import type { LandofileShape } from "./landofile.ts";
import type { AuthoringDeepPartial, AuthoringRootEncoded, WithVariants } from "./landofile-authoring.ts";
import type { LandofileOverride, LandofileReset } from "./landofile-directive.ts";

export type LandofileOverlayValue<T> = T extends readonly unknown[]
  ? { readonly [K in keyof T]: LandofileOverlayValue<T[K]> }
  : T extends object
    ? {
        readonly [K in keyof T]:
          | LandofileOverlayValue<T[K]>
          | LandofileOverride<LandofileOverlayValue<T[K]>>
          | LandofileReset;
      }
    : T;

export type LandofileOverlayInput = WithVariants<
  LandofileOverlayValue<
    AuthoringDeepPartial<AuthoringRootEncoded<Schema.Codec.Encoded<typeof LandofileShape>>>
  >,
  boolean | string
>;
export type LandofileDecodedOverlay = LandofileOverlayValue<typeof LandofileShape.Type>;
