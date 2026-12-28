# Fixed inspection evidence

Run the parent graph/reference.sh from Bash. It stages the pure Blood projector, a bounded stdio caller and a compiled upstream comparator. No engine adapter, transport, socket, user project or image pull participates. The caller accepts one synthetic JSON envelope up to 32 KiB. Its output contains only six enum values.

The scenario uses the single web service from acceptance/contract/identity.blood and the fixed synthetic receipt identities from acceptance/memory/contracts.blood. It replaces that test’s placeholder image ID with the registry config digest. It is independent of the joint BusyBox graph, whose tag cannot establish an image ID.

| Evidence | Meaning |
|---|---|
| receipt | Synthetic endpoint, engine, run, 201 body, full container ID, name and labels match fixed expectations. |
| image | Registry index reference, Linux amd64 config ID, selected image defaults and both container image fields agree. |
| process | Reported user, working directory, entrypoint, command, environment and healthcheck match. |
| attachments | Declared and reported mounts, ports, networks, devices, namespace and isolation settings match the limited sample. |
| fixture | Combined result across the four independent sections. Refused outranks Unknown. |
| inventory | Always Unknown. The sample cannot establish absence of other resources. |

Known is equality of the listed response fields only. Missing keys yield Unknown. Explicit null is accepted only where the fixture explicitly requires null. Extra fields, mismatches, malformed data and duplicate keys are refused. The closed envelope deliberately excludes other Docker fields. It is unsuitable for arbitrary live inspect bodies. A matching section may coexist with a refused receipt. No result proves effective kernel enforcement, continuous runtime state, ownership or permission to act. No path, label, environment value or engine payload is returned.

Registry metadata pinned the golang:1.23.12-alpine OCI index 383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f to Linux amd64 manifest a7ecaac5efda22510d8c903bdc6b19026543f1eac3317d47363680df22161bd8 and config 72fd06a5dd05d7cb31d0fa2a125e89eecc16fbff26acf95bbd2762cdcfb5af38. The manifest is a registry fact outside these responses. This test does not authenticate publisher signatures, downloaded layers or a running image.

The compiled TypeScript checks use decodeImageInspectDigest, inspectImageId, InspectMounts and the replan readers for binds, networks, labels and image reference. They validate shared observations. The closed shape, refusal precedence, exact pin policy and receipt rules are native fixture assertions.
