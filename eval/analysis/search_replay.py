"""Compare paired, archived CLI query replies without running a model or index."""

import argparse
import json
import re
from pathlib import Path


def _stock_paths(stdout: str) -> list[str]:
    result = json.loads(stdout)
    if not isinstance(result, dict) or result.get("partial") or result.get("error"):
        raise ValueError("expected a complete stock query result")
    paths = []
    for key in ("process_symbols", "definitions"):
        hits = result.get(key)
        if not isinstance(hits, list) or not all(isinstance(hit, dict) for hit in hits):
            raise ValueError(f"expected an array of hits for {key}")
        for hit in hits:
            path = hit.get("filePath")
            if path:
                if not isinstance(path, str):
                    raise ValueError("invalid filePath")
                paths.append(path)
    return paths


def _compact_paths(stdout: str, files: set[str]) -> list[str]:
    if stdout.rstrip("\r\n") == "No file pointers found.":
        return []
    if not stdout.strip():
        raise ValueError("blank compact reply")
    paths = []
    for line in stdout.splitlines():
        # A file name can itself contain spaces or ":123". Never silently
        # choose one interpretation or drop a line and improve later ranks.
        candidates = [line[: m.start()] for m in re.finditer(r"(?= |:[1-9][0-9]*(?: |$)|$)", line)]
        matches = files.intersection(candidates)
        if len(matches) != 1:
            raise ValueError(f"unknown or ambiguous compact pointer: {line!r}")
        paths.append(matches.pop())
    return paths


def _rank(paths: list[str], reference: set[str]) -> int | None:
    return next((i for i, path in enumerate(dict.fromkeys(paths), 1) if path in reference), None)


def _file_set(values: list[str]) -> set[str]:
    if not isinstance(values, list) or not values or not all(isinstance(v, str) and v for v in values):
        raise ValueError("expected a nonempty list of file paths")
    return set(values)


def score_search_replay(archive: dict) -> dict:
    files = _file_set(archive["files"])
    totals = {arm: {"top1": 0, "top5": 0, "stdout_bytes": 0} for arm in ("stock", "compact")}
    paired = {}
    missing = {}
    for case in archive["cases"]:
        key = case["id"]
        if not isinstance(key, str) or not key or key in paired or key in missing:
            raise ValueError(f"missing or duplicate trial ID: {key!r}")
        reference = _file_set(case["reference"])
        absent = [arm for arm in totals if case.get(arm) is None]
        if absent:
            missing[key] = absent
            continue
        ranks = {}
        for arm, summary in totals.items():
            stdout = case[arm]
            if not isinstance(stdout, str):
                raise ValueError(f"{key}: expected {arm} stdout as text")
            paths = _stock_paths(stdout) if arm == "stock" else _compact_paths(stdout, files)
            rank = _rank(paths, reference)
            ranks[arm] = rank
            summary["top1"] += rank == 1
            summary["top5"] += rank is not None and rank <= 5
            summary["stdout_bytes"] += len(stdout.encode("utf-8"))
        paired[key] = ranks
    return {"pairs": len(paired), "totals": totals, "ranks": paired, "missing": missing}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    try:
        report = score_search_replay(json.loads(args.archive.read_text(encoding="utf-8")))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.error(f"invalid search archive: {exc}")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
