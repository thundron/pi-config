#!/usr/bin/env python3
"""Read declared contract and handoffs; do not infer implementation agreement."""

import argparse
import json
from pathlib import Path


MAX_BYTES = 64 * 1024


def load(path):
    with path.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError(f"{path}: exceeds {MAX_BYTES} bytes")
    obj = json.loads(data)
    if not isinstance(obj, dict):
        raise ValueError(f"{path}: expected an object")
    revision = obj.get("revision")
    if type(revision) is not int or revision < 1:
        raise ValueError(f"{path}: revision must be a positive integer")
    return obj


def string_map(obj, field):
    result = obj.get(field, {})
    if not isinstance(result, dict) or not all(isinstance(v, str) for v in result.values()):
        raise ValueError(f"{field}: expected an object with string values")
    return result


def inspect(brief, handoffs):
    fixed = string_map(brief, "fixed")
    provisional = string_map(brief, "provisional")
    if fixed.keys() & provisional.keys():
        raise ValueError("a key cannot be both fixed and provisional")
    report = {"stale": [], "fixed_mismatches": [], "open_differences": [], "undeclared": []}
    assumptions = {}
    for name, handoff in handoffs:
        if handoff["revision"] != brief["revision"]:
            report["stale"].append(name)
            # Older declarations are useful for diagnosis, but not current votes.
            continue
        for key, value in string_map(handoff, "assumptions").items():
            if key in fixed:
                if value != fixed[key]:
                    report["fixed_mismatches"].append({"key": key, "handoff": name, "expected": fixed[key], "declared": value})
            elif key in provisional:
                assumptions.setdefault(key, {})[name] = value
            else:
                report["undeclared"].append({"key": key, "handoff": name})
    for key, values in assumptions.items():
        if len(set(values.values())) > 1:
            report["open_differences"].append({"key": key, "declared": values})
    report["verification"] = "not assessed: compare the real implementations with independent tests"
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("brief", type=Path)
    parser.add_argument("handoffs", nargs="+", type=Path)
    args = parser.parse_args()
    if len(args.handoffs) > 16 or len(set(args.handoffs)) != len(args.handoffs):
        parser.error("pass up to 16 distinct handoffs")
    try:
        result = inspect(load(args.brief), [(str(path), load(path)) for path in args.handoffs])
    except (ValueError, RecursionError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
