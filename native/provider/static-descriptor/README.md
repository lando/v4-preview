# Bundled Hugo web descriptor

The root `recipes:describe hugo --preview` command uses the existing App
recipe planner and selects `web` with start semantics. The App bridge derives
the preview and provider facts from the same immutable desired graph. A
selection involving the builder or a different recipe is outside this
descriptor's scope. The CLI renders the existing public fields from the
descriptor's summary. It exposes neither the launch arguments nor inline bytes.
A conclusive preview records desired state. The command does not prepare or
start a service.

`provider.bundledStaticDescriptor(service, artifact, documentRoot, port)`
constructs an opaque descriptor for the exact admitted web profile. Its
detached summary contains the internal HTTP endpoint, desired TCP
healthcheck, and ordered mount intents. The full view adds the stock Nginx
launcher and three upstream inline payloads with their modes. The launcher
and payloads are generated from the bundled TypeScript source and checked in
for the native build. The host cannot use the constructor as evidence of an
applied plan, an admitted engine, resource ownership, or consent.

The descriptor preserves the image reference as a tag. Image resolution,
engine/network identity and exclusive custody, process user, actual bind and
home storage sources, inline realization, runtime environment, host aliases,
placement, routing and provider consent remain explicit preparation steps.
The TypeScript reference uses a test provider for planning. Its final
`processUser`, host-dependent labels and values, sidecars and publication
state cannot be assigned to a real engine from this comparison. The launcher
is compared as data. The tests do not run it, pull an image, realize a mount
or connect to any engine.

With the repository-pinned Bun dependencies and generated TypeScript modules
available, run `bash native/provider/static-descriptor/test.sh` from the
repository root. It compiles the actual App bridge and provider descriptor
without transport, checks the generated assets byte for byte, and compares
the result against the compiled TypeScript planner with its bundled Hugo
fixture. `python3 -B native/test-recipes.py` exercises the root preview after
the native build.
