"""Compare paired, archived CLI query replies without running a model or index."""

import argparse
import json
import re
import sys


def _stock_paths(result: dict) -> list[str]:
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


def _validate_stock_paths(paths: list[str], snapshot: set[str], trial_id: str) -> None:
    for path in paths:
        if path not in snapshot:
            raise ValueError(f"{trial_id}: unknown stock pointer: {path!r}")


def _display_path(path: str) -> str:
    # Mirror formatPathForTerminal and compact-query's singleLine. A literal
    # filename can look like a JSON string, so decoding the reply is ambiguous.
    if re.search(r"[\x00-\x1f\x7f-\x9f]", path):
        path = json.dumps(path, ensure_ascii=False)
    return re.sub(r"[\x7f-\x9f\u2028\u2029]", lambda m: f"\\u{ord(m[0]):04x}", path)


def _stock_notices(stock: dict) -> list[str]:
    notices = []
    if stock.get("warning"):
        notices.append(stock["warning"])
    integrity = stock.get("graph_integrity")
    if integrity is not None:
        if not isinstance(integrity, dict):
            raise ValueError("invalid stock graph integrity")
        if integrity.get("status") == "unverified" and integrity.get("note"):
            notices.append(integrity["note"])
    stale = stock.get("staleness")
    if stale is not None:
        if not isinstance(stale, dict) or not isinstance(stale.get("status"), str):
            raise ValueError("invalid stock staleness")
        if stale["status"] != "current":
            notices.append(stale.get("hint") or stale["status"])
    if not all(isinstance(note, str) for note in notices):
        raise ValueError("invalid stock notice")
    return [_display_path(note) for note in notices]


# queryCompact reports the branch even when the stock backend omits it.
# A Git ref cannot contain a space or colon; don't consume a file location.
_BRANCH_HEADER = re.compile(r"Indexed branch: [^ :\x00-\x1f\x7f]+")


def _pointer_lines(stdout: str, stock: dict) -> list[str]:
    lines = stdout.splitlines()
    branch = stock.get("indexedBranch")
    unpaired_header = []
    if branch is not None:
        if not isinstance(branch, str) or not branch or lines[:1] != [f"Indexed branch: {_display_path(branch)}"]:
            raise ValueError("invalid or mismatched stock branch")
        lines = lines[1:]
    elif lines and _BRANCH_HEADER.fullmatch(lines[0]):
        # Keep this line for the snapshot ambiguity check in _compact_paths.
        unpaired_header = lines[:1]
        lines = lines[1:]
    if not lines or lines[0] == "Partial results":
        raise ValueError("expected a complete compact reply")
    notices = _stock_notices(stock)
    if lines[: len(notices)] != notices or len(lines) <= len(notices):
        raise ValueError("mismatched or incomplete compact reply")
    pointers = lines[len(notices) :]
    if any(_BRANCH_HEADER.fullmatch(line) for line in pointers):
        raise ValueError("misplaced compact branch header")
    return unpaired_header + pointers


def _compact_paths(lines: list[str], files: dict[str, list[str]]) -> list[str]:
    if lines and _BRANCH_HEADER.fullmatch(lines[0]):
        if lines[0] in files:
            raise ValueError("ambiguous compact branch header")
        lines = lines[1:]
    paths = []
    for line in lines:
        # A file name can itself contain spaces or ":123". Never silently
        # choose one interpretation or drop a line and improve later ranks.
        candidates = [line[: m.start()] for m in re.finditer(r"(?= |:[1-9]\d*(?: |$)|$)", line, re.ASCII)]
        matches = [path for candidate in candidates for path in files.get(candidate, ())]
        if line == "No file pointers found.":
            if len(lines) == 1 and not matches:
                return []
            raise ValueError("ambiguous compact empty result")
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


def _display_index(paths: set[str]) -> dict[str, list[str]]:
    files: dict[str, list[str]] = {}
    for path in paths:
        files.setdefault(_display_path(path), []).append(path)
    return files


def score_search_replay(archive: dict) -> dict:
    snapshot = _file_set(archive["files"])
    files = _display_index(snapshot)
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
        if not all(isinstance(case[arm], str) for arm in totals):
            raise ValueError(f"{key}: expected stdout as text")
        stock = json.loads(case["stock"])
        stock_paths = _stock_paths(stock)
        _validate_stock_paths(stock_paths, snapshot, key)
        ranks = {
            "stock": _rank(stock_paths, reference),
            "compact": _rank(_compact_paths(_pointer_lines(case["compact"], stock), files), reference),
        }
        for arm, rank in ranks.items():
            summary = totals[arm]
            summary["top1"] += rank == 1
            summary["top5"] += rank is not None and rank <= 5
            summary["stdout_bytes"] += len(case[arm].encode("utf-8"))
        paired[key] = ranks
    return {"pairs": len(paired), "totals": totals, "ranks": paired, "missing": missing}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, epilog="Read a JSON archive from stdin.")
    parser.parse_args()
    try:
        report = score_search_replay(json.load(sys.stdin.buffer))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.error(f"invalid search archive: {exc}")
    else:
        print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
