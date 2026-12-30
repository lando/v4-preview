# Plan wire policy

Generate from the SDK with `bun native/plan/check-generated.ts --write`.
`bun run codegen:check` compares fresh output with the tracked Blood files.
The native test gate does not need Bun.

- Closed records reject unknown and duplicate keys. Typed record maps retain
  insertion order. Extension data and provenance are open, as in the SDK.
- Optional wire keys keep their omission, including the SDK defaults `2`
  (route priority), `data` (store kind), `false` (file log options), and `warn`
  (deprecation severity). An inspector can distinguish a historical omission
  from an explicitly written default. The decoder validates environment
  descriptors but does not coalesce their text parts as the SDK does; this
  preserves the wire value read by non-executing clients.
- `reviewed-filters.json` inventories SDK filter nodes without JSON Schema
  annotations. The generator refuses unreviewed changes to that inventory.
  The Git locator grammar is delegated to source acquisition; the typed build
  extension is data, not authority to use a locator.
- `PortablePath` and `AbsolutePath` are string brands, not SDK JSON
  validators. Admission requires non-root absolute mount destinations, as
  the SDK planner's container-destination policy does. It does not apply that
  rule to values with different semantics, such as an event working directory
  or a file sync target at the volume root.
- The SDK's wire schema permits incomplete probe payloads and arbitrary route
  index numbers. Native probe and port types apply the provider's lowering
  rules at decode, and admission checks route indexes against the app's route
  array. `kind: none` does not schedule a probe, and its otherwise-unused
  fields remain inspectable. Native does not require a primary service.
- The SDK's numeric-last-label and TLS wildcard rules belong to planning, not
  persisted route shape. This package checks the wire hostname grammar and
  certificate identities but does not re-plan the route.

## Admission differential

In the 4,913-plan mutation replay, native and `CurrentExecutableAppPlan` agreed
on 4,866 cases. Native did not admit any plan refused by the SDK. Of the 47
cases the SDK's schema alone admits:

| Cases | Native refusal | Verified reference behavior |
| ---: | --- | --- |
| 40 | Empty or non-absolute mount destination | The planner's `parseContainerDestination` refuses all 40 targets. The already-assembled plans passed `validateAppPlan`, `validateServiceProbes`, and both container-provider preflight checks. Do not assume the reference revalidates mount destinations if callers bypass planning. |
| 1 | Command probe without `command` | `validateServiceProbes` and both container-provider preflight checks refuse the same plan before mutation. Native refuses at decode to keep the command variant valid. |
| 1 | A removed route leaves an index outside the route table | The reference preflight checks accepted the mutated plan. The native admission check prevents a service reference from naming a missing route. |
| 5 | Negative or fractional route index | The reference preflight checks accepted these plans. `RouteRef.index` is a nonnegative integer in the native public type; admitting these values while retaining them on the wire would require changing that contract. |

The mount and route checks are intentional native safeguards, not claims of
later reference rejection. For the route cases, the global recorded-plan
composer rejects missing references, but the ordinary user-app checks used
above do not. The plan fixtures do not exercise container creation, and no
engine mutation is part of this comparison.
