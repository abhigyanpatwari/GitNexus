#!/usr/bin/env python3
"""Report the actual callable selected at each explicit CPython fixture call."""

import contextlib
import io
import json
import sys
from dataclasses import dataclass
from functools import cache, partial
from pathlib import Path
from types import FunctionType, MethodType, SimpleNamespace

sys.dont_write_bytecode = True
from python_source import FixtureIndex, Site


@cache
def bytecode_positions(code):
    # RAISE may point at an inline cache, including on rejected argument binding.
    return list(code.co_positions())


def function_code(value):
    if isinstance(value, (MethodType, staticmethod, classmethod)):
        value = value.__func__
    return value.__code__ if isinstance(value, FunctionType) else None


def slot_code(cls, name):
    for base in type.__getattribute__(cls, '__mro__'):
        namespace = type.__getattribute__(base, '__dict__')
        if name in namespace:
            return function_code(namespace[name])
    return None


@cache
def thread_guard():
    # Monitoring is interpreter-wide. An empty Context can still start a
    # thread while the fixture is running.
    active = SimpleNamespace(trace=None)

    def audit(event, _args):
        # These events fire even when a partial or an alias invokes the C entry point.
        if event in {'_thread.start_new_thread', '_thread.start_joinable_thread'}:
            trace = active.trace
            if trace is not None:
                trace.thread_attempted = True
                raise RuntimeError('Fixture-created threads are unsupported')

    sys.addaudithook(audit)
    return active


@dataclass(frozen=True)
class Pending:
    site: Site
    target: str | None
    entry_codes: tuple


class FixtureTrace:
    def __init__(self, index):
        self.index = index
        self.sites = {}
        self.edges = {}
        self.observations = {}
        self.pending = {}
        self.instrumented = {}
        self.errors = set()
        self.tool_id = sys.monitoring.PROFILER_ID
        self.thread_attempted = False

    def called_object(self, obj, site):
        if type(obj) is partial:
            return self.called_object(obj.func, site)
        if isinstance(obj, type):
            module = sys.modules.get(type.__getattribute__(obj, '__module__'))
            file = getattr(module, '__file__', None)
            line = type.__getattribute__(obj, '__dict__').get('__firstlineno__')
            name = type.__getattribute__(obj, '__name__')
            # A class factory can assign the fixture module without a source declaration.
            target = self.index.declaration(file, line, name) if line is not None else None
            entries = (slot_code(obj, '__new__'), slot_code(obj, '__init__'),
                       slot_code(type(obj), '__call__'))
            return Pending(site, target, entries)
        code = function_code(obj) or slot_code(type(obj), '__call__')
        target = self.index.function_declaration(code) if code else None
        return Pending(site, target, (code,))

    def on_call(self, code, offset, obj, _arg):
        source = self.index.files.get(code.co_filename)
        if source is None:
            return
        try:
            sites = source.calls_by_offset(code)
            if offset not in sites:
                pos = bytecode_positions(code)[offset // 2]
                raise ValueError(f'Unmapped call instruction in {source.file} {code.co_name}: {pos}')
            site = sites[offset]
            if site is not None:
                self.pending[sys._getframe(1)] = self.called_object(obj, site)
        except ValueError as error:
            self.errors.add(str(error))
            raise

    def on_start(self, code, _offset):
        frame = sys._getframe(1)
        parent = frame.f_back
        pending = self.pending.get(parent)
        if pending is not None and any(code is entry for entry in pending.entry_codes):
            # Entering the callable proves binding even when its body then raises.
            self.finish(parent)
        if code.co_filename in self.index.files and id(code) not in self.instrumented:
            self.instrumented[id(code)] = code
            sys.monitoring.set_local_events(self.tool_id, code, sys.monitoring.events.INSTRUCTION)

    def on_instruction(self, _code, _offset):
        # A generator/coroutine call returns an object before its first PY_START.
        # The next instruction in its caller proves creation, independent of resumption.
        self.finish(sys._getframe(1))

    def finish(self, frame):
        pending = self.pending.pop(frame, None)
        if pending is None:
            return
        site, target = pending.site, pending.target
        if target is None:
            self.observe(site, 'external')
        else:
            self.sites[site, target] = {**site.record(), 'status': 'resolved', 'target': target}
            self.edges[site.owner, target] = {'from': site.owner, 'to': target}

    def observe(self, site, status, exception=None):
        record = {**site.record(), 'status': status}
        if exception is not None:
            record['exception'] = exception
        self.observations[site, status, exception] = record

    def on_raise(self, code, offset, exc):
        source = self.index.files.get(code.co_filename)
        if source is None:
            return
        frame = sys._getframe(1)
        pending = self.pending.pop(frame, None)
        pos = bytecode_positions(code)[offset // 2]
        if pending is None and pos in source.context_expressions:
            # BEFORE_WITH and __exit__ can raise at the manager's position
            # after that expression was successfully evaluated.
            if source.calls_by_offset(code).get(frame.f_lasti) is None:
                return
        site = pending.site if pending else source.calls.get(pos) or source.lookups.get(pos)
        if site is not None:
            self.observe(site, 'raises', type(exc).__name__)

    def run(self, compiled):
        monitor = sys.monitoring
        monitor.use_tool_id(self.tool_id, 'GitNexus CPython conformance')
        events = monitor.events
        callbacks = {events.CALL: self.on_call, events.RAISE: self.on_raise,
                     events.PY_START: self.on_start, events.INSTRUCTION: self.on_instruction}
        guard = thread_guard()
        previous, guard.trace = guard.trace, self
        try:
            for event, callback in callbacks.items():
                monitor.register_callback(self.tool_id, event, callback)
            monitor.set_events(self.tool_id, events.CALL | events.RAISE | events.PY_START)
            with contextlib.redirect_stdout(io.StringIO()):
                exec(compiled, {'__name__': '__main__'})
        finally:
            guard.trace = previous
            monitor.set_events(self.tool_id, 0)
            for code in self.instrumented.values():
                monitor.set_local_events(self.tool_id, code, 0)
            for event in callbacks:
                monitor.register_callback(self.tool_id, event, None)
            monitor.free_tool_id(self.tool_id)

    def report(self):
        if self.thread_attempted:
            raise RuntimeError('Fixture-created threads are unsupported')
        if self.errors:
            raise RuntimeError('\n'.join(sorted(self.errors)))
        sources = self.index.files.values()
        return {
            'producer': 'CPython',
            'sites': list(self.sites.values()),
            'edges': list(self.edges.values()),
            'observations': list(self.observations.values()),
            'operands': [item for source in sources for item in source.operands],
            'calls': [
                site.record() for source in sources
                for site in (*source.sites.values(), *source.applications)
            ],
            'declarations': [decl for source in sources for decl in source.declarations],
        }


def run_report(fixture_dir, entry_code):
    index = FixtureIndex(fixture_dir)
    trace = FixtureTrace(index)
    old_path = sys.path.copy()
    sys.path.insert(0, str(index.fixture_dir))
    try:
        trace.run(compile(entry_code, '<conformance-entry>', 'exec'))
    finally:
        sys.path[:] = old_path
    return trace.report()


def main():
    if len(sys.argv) != 3:
        sys.exit('Usage: python-report.py <fixture_dir> <entry_code>')
    if sys.implementation.name != 'cpython' or sys.version_info[:2] != (3, 13):
        sys.exit('Python conformance requires CPython 3.13')
    print(json.dumps(run_report(Path(sys.argv[1]), sys.argv[2]), indent=2))


if __name__ == '__main__':
    main()
