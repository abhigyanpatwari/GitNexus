#!/usr/bin/env python3
"""CPython runtime + AST call-resolution reporter for compiler conformance.

Executes a fixture's configured Python entrypoint under `sys.setprofile`,
maps selected in-fixture calls via PEP 657 bytecode positions
and AST spans to UTF-16 source coordinates, and emits a conformance JSON report
compatible with `tools/compiler-conformance/compare.mjs`.
"""

from __future__ import annotations

import ast
import contextlib
import dis
import inspect
import io
import json
import os
import sys
import tokenize
from functools import cache
from pathlib import Path
from types import CodeType, FrameType
from typing import Any

sys.dont_write_bytecode = True
SUSPENDED_CODE_FLAGS = inspect.CO_GENERATOR | inspect.CO_COROUTINE | inspect.CO_ASYNC_GENERATOR


def utf8_col_to_utf16(line_text: str, utf8_byte_col: int) -> int:
    """Convert a 0-based UTF-8 byte offset on a line into a UTF-16 code-unit offset."""
    prefix = line_text.encode("utf-8")[:utf8_byte_col].decode("utf-8", errors="replace")
    return len(prefix.encode("utf-16-le")) // 2


@cache
def call_positions(code: CodeType) -> dict[int, dis.Positions]:
    """Find the positions of explicit call instructions and their inline caches."""
    instructions = list(dis.get_instructions(code))
    positions: dict[int, dis.Positions] = {}
    for instruction, following in zip(instructions, instructions[1:]):
        if instruction.opname in {"CALL", "CALL_KW", "CALL_FUNCTION_EX"}:
            # CPython 3.11 can leave f_lasti on a CALL's last inline-cache slot.
            for offset in range(instruction.offset, following.offset, 2):
                positions[offset] = instruction.positions
    return positions


def _index_call(
    node: ast.Call, lines: list[str], file_calls: dict[dis.Positions, tuple[str, str, str]]
) -> None:
    if node.end_lineno is None or node.end_col_offset is None:
        return
    if isinstance(node.func, ast.Name):
        name = node.func.id
    elif isinstance(node.func, ast.Attribute):
        name = node.func.attr
    else:
        return

    start = utf8_col_to_utf16(lines[node.lineno - 1], node.col_offset)
    end = utf8_col_to_utf16(lines[node.end_lineno - 1], node.end_col_offset)
    position = dis.Positions(
        node.lineno, node.end_lineno, node.col_offset, node.end_col_offset
    )
    call = (name, f"{node.lineno}:{start}", f"{node.end_lineno}:{end}")
    file_calls[position] = call

    method = node.func
    if (
        isinstance(method, ast.Attribute)
        and method.end_lineno is not None
        and method.end_lineno != node.lineno
        and method.end_col_offset is not None
    ):
        # CPython can shift an optimized method CALL to the attribute line.
        # It subtracts the attribute's Unicode length from the AST byte offset.
        method_start = method.end_col_offset - len(name)
        shifted = dis.Positions(
            method.end_lineno, node.end_lineno, method_start, node.end_col_offset
        )
        file_calls[shifted] = call


class FixtureIndex:
    """AST-derived declarations and call spans for all .py files in a fixture."""

    def __init__(self, fixture_dir: Path) -> None:
        self.fixture_dir = fixture_dir.resolve()
        self.decls: dict[tuple[str, int, str], str] = {}
        self.calls: dict[str, dict[dis.Positions, tuple[str, str, str]]] = {}
        self._index_all()

    def _rel(self, abs_path: Path) -> str:
        return abs_path.relative_to(self.fixture_dir).as_posix()

    def _index_all(self) -> None:
        for py_file in sorted(self.fixture_dir.rglob("*.py")):
            abs_resolved = py_file.resolve()
            rel = self._rel(abs_resolved)
            with tokenize.open(abs_resolved) as source_file:
                source = source_file.read()
            # Universal newline handling normalizes CRLF/CR. Unicode separators
            # inside strings do not start a new physical Python source line.
            lines = source.split("\n")
            tree = ast.parse(source, filename=str(abs_resolved))

            file_calls: dict[dis.Positions, tuple[str, str, str]] = {}
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    col_u16 = utf8_col_to_utf16(lines[node.lineno - 1], node.col_offset)
                    decl = f"{rel}#{node.lineno}:{col_u16}"
                    first_line = (
                        node.decorator_list[0].lineno if node.decorator_list else node.lineno
                    )
                    self.decls[(str(abs_resolved), first_line, node.name)] = decl
                elif isinstance(node, ast.Call):
                    _index_call(node, lines, file_calls)
            self.calls[str(abs_resolved)] = file_calls

    def in_fixture(self, filename: str) -> str | None:
        if filename.startswith("<"):
            return None
        try:
            resolved = str(Path(filename).resolve())
        except OSError:
            return None
        root_str = str(self.fixture_dir)
        if resolved == root_str or resolved.startswith(root_str + os.sep):
            return resolved
        return None

    def find_call_span(
        self, abs_file: str, frame: FrameType, callee_name: str
    ) -> tuple[str, str] | None:
        position = call_positions(frame.f_code).get(frame.f_lasti)
        if position is not None:
            call = self.calls.get(abs_file, {}).get(position)
            if call is not None and call[0] == callee_name:
                return call[1], call[2]
        return None


class FixtureTrace:
    """Collect the declarations and sites observed while running one fixture."""

    def __init__(self, index: FixtureIndex, names: set[str]) -> None:
        self.index = index
        self.names = names
        self.sites_seen: set[tuple[str, str, str, str]] = set()
        self.edges_seen: set[tuple[str, str]] = set()
        self.sites: list[dict[str, str]] = []
        self.edges: list[dict[str, str]] = []
        self.errors: set[str] = set()
        self.observed_names: set[str] = set()

    def profile(self, frame: FrameType, event: str, arg: Any) -> None:
        if event == "call":
            self._record_call(frame)
        elif event == "c_call" and arg.__module__ == "_thread" and arg.__name__ in {
            "start_new", "start_new_thread", "start_joinable_thread",
        }:
            self.errors.add("Fixture-created threads are unsupported")

    def _record_call(self, frame: FrameType) -> None:
        callee_code = frame.f_code
        callee_name = callee_code.co_name
        if callee_name.startswith("<") or (self.names and callee_name not in self.names):
            return
        callee_file = self.index.in_fixture(callee_code.co_filename)
        caller_frame = frame.f_back
        if callee_file is None or caller_frame is None:
            return
        caller_code = caller_frame.f_code
        caller_file = self.index.in_fixture(caller_code.co_filename)
        if caller_file is None:
            return

        rel_caller = self.index._rel(Path(caller_file))
        location = f"{rel_caller}:{caller_frame.f_lineno}"
        if callee_code.co_flags & SUSPENDED_CODE_FLAGS:
            self.errors.add(f"{location}: Unsupported selected generator or coroutine {callee_name!r}")
            return
        callee_decl = self.index.decls.get((callee_file, callee_code.co_firstlineno, callee_name))
        if callee_decl is None:
            self.errors.add(f"{location}: No source declaration for selected callee {callee_name!r}")
            return
        caller_decl = rel_caller if caller_code.co_name == "<module>" else self.index.decls.get(
            (caller_file, caller_code.co_firstlineno, caller_code.co_name)
        )
        if caller_decl is None:
            self.errors.add(f"{location}: Unsupported caller {caller_code.co_name} for {callee_name!r}")
            return
        span = self.index.find_call_span(caller_file, caller_frame, callee_name)
        if span is None:
            self.errors.add(f"{location}: No explicit call site for {callee_name!r}")
            return

        self.observed_names.add(callee_name)
        edge_key = (caller_decl, callee_decl)
        if edge_key not in self.edges_seen:
            self.edges_seen.add(edge_key)
            self.edges.append({"from": caller_decl, "to": callee_decl})

        start, end = span
        site_key = (rel_caller, start, end, callee_decl)
        if site_key not in self.sites_seen:
            self.sites_seen.add(site_key)
            self.sites.append(
                {
                    "file": rel_caller,
                    "start": start,
                    "end": end,
                    "status": "resolved",
                    "target": callee_decl,
                }
            )

    def report(self) -> dict[str, Any]:
        missing = self.names - self.observed_names
        if missing:
            self.errors.add(f"No in-fixture call sites for selected names: {', '.join(sorted(missing))}")
        if self.errors:
            raise RuntimeError("\n".join(sorted(self.errors)))
        if not self.sites:
            raise RuntimeError("No in-fixture call sites found")

        return {"producer": "CPython", "sites": self.sites, "edges": self.edges}


def run_report(fixture_dir: Path, entry_code: str, names: set[str]) -> dict[str, Any]:
    index = FixtureIndex(fixture_dir)
    trace = FixtureTrace(index, names)
    sys.path.insert(0, str(index.fixture_dir))
    ns: dict[str, Any] = {}
    compiled = compile(entry_code, "<conformance-entry>", "exec")
    old_profiler = sys.getprofile()
    sys.setprofile(trace.profile)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            exec(compiled, ns)
    finally:
        sys.setprofile(old_profiler)
        if sys.path and sys.path[0] == str(index.fixture_dir):
            sys.path.pop(0)

    return trace.report()


def main() -> None:
    if len(sys.argv) < 3:
        print(
            "Usage: python-report.py <fixture_dir> <entry_code> [names...]",
            file=sys.stderr,
        )
        sys.exit(2)
    if sys.implementation.name != "cpython" or sys.version_info < (3, 11):
        sys.exit("Python conformance requires CPython 3.11 or newer")
    fixture_dir = Path(sys.argv[1])
    entry_code = sys.argv[2]
    names = set(sys.argv[3:])
    report = run_report(fixture_dir, entry_code, names)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
