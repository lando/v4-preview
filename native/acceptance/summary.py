"""Separate command behavior, alias coverage and repeated discovery probes."""

from collections import Counter, defaultdict


def coverage(plan, results, legacy):
    groups = defaultdict(Counter)
    markers = defaultdict(Counter)
    families = defaultdict(Counter)
    functional = Counter()
    for case in plan:
        family = case.name.split("/", 1)[0]
        status = results[case.name]["status"]
        families[family][status] += 1
        if family == "marker":
            layout = " ".join(sorted(case.files)) or "(empty)"
            markers[layout][status] += 1
        else:
            functional[status] += 1
            groups[case.contract or case.name][status] += 1

    contracts = {}
    for name, statuses in groups.items():
        if set(statuses) - {"pass", "unselected"}:
            verdict = "failed"
        elif not statuses["pass"]:
            verdict = "unselected"
        elif statuses["unselected"]:
            verdict = "partial"
        else:
            verdict = "pass"
        contracts[name] = {"status": verdict, "cases": statuses}
    return {
        "legacy_counts": Counter(results[name]["status"] for name in legacy),
        "legacy_functional_cases": Counter(
            results[name]["status"] for name in legacy if not name.startswith("marker/")
        ),
        "families": families,
        "functional_cases": functional,
        "contract_counts": Counter(item["status"] for item in contracts.values()),
        "contracts": contracts,
        "marker_layouts": markers,
    }
