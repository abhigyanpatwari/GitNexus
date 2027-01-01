/**
 * `with EXPR as x` binds the value that `EXPR.__enter__()` returns, and
 * `async with` the one that awaiting `EXPR.__aenter__()` returns (Language
 * Reference 8.5, 8.9.3). That value can belong to a different class than the
 * context manager, so every project declares a decoy method of the same name.
 */
import assert from 'node:assert/strict';
import {
  describeInlineProjects,
  getRelationships,
  type PipelineResult,
} from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

function methodsCalledFrom(result: PipelineResult, caller: string): string[] {
  const targets = getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.targetLabel === 'Method')
    .map((edge) => edge.rel.targetId.replace(/^Method:.*?:|#\d+$/g, ''));
  return ordered([...new Set(targets)]);
}

function checkMethodCalls(expected: Readonly<Record<string, readonly string[]>>) {
  return (result: PipelineResult): void => {
    const actual = Object.fromEntries(
      Object.keys(expected).map((caller) => [caller, methodsCalledFrom(result, caller)]),
    );
    assert.deepEqual(actual, expected);
  };
}

describeInlineProjects('context manager targets', [
  {
    name: 'types the target by the value __enter__ returns, not by the manager',
    id: 'inline/with-enter-result',
    files: {
      'db.py': `class Session:
    def __enter__(self) -> "Session":
        return self

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Session.commit"


class Pool:
    def __enter__(self) -> Session:
        return Session()

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Pool.commit"
`,
      'app.py': `from db import Pool, Session


def save_plain():
    s = Session()
    return s.commit()


def save_with():
    with Session() as s:
        return s.commit()


def save_with_pool():
    with Pool() as s:
        return s.commit()
`,
    },
    verify: checkMethodCalls({
      save_plain: ['Session.commit'],
      save_with: ['Session.commit'],
      save_with_pool: ['Session.commit'],
    }),
  },
  {
    name: 'types an async target by the value awaiting __aenter__ returns',
    id: 'inline/with-async-enter-result',
    files: {
      'app.py': `class AsyncSession:
    async def __aenter__(self) -> "AsyncSession":
        return self

    async def __aexit__(self, *exc) -> None:
        pass

    def commit(self):
        return "AsyncSession.commit"


class DualSession:
    def __enter__(self) -> "DualSession":
        return self

    def __exit__(self, *exc) -> None:
        pass

    async def __aenter__(self) -> AsyncSession:
        return AsyncSession()

    async def __aexit__(self, *exc) -> None:
        pass

    def commit(self):
        return "DualSession.commit"


async def save_async():
    async with AsyncSession() as s:
        return s.commit()


def save_dual():
    with DualSession() as s:
        return s.commit()


async def save_dual_async():
    async with DualSession() as s:
        return s.commit()
`,
    },
    verify: checkMethodCalls({
      save_async: ['AsyncSession.commit'],
      save_dual: ['DualSession.commit'],
      save_dual_async: ['AsyncSession.commit'],
    }),
  },
  {
    name: 'types the target by an unannotated entry that returns its receiver',
    id: 'inline/with-implicit-self-entry',
    files: {
      'app.py': `class Session:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def commit(self):
        return "Session.commit"


class AuditedSession(Session):
    def commit(self):
        return "AuditedSession.commit"


class AsyncSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        pass

    def commit(self):
        return "AsyncSession.commit"


class Lease:
    def __init__(self):
        self.session = Session()

    def __enter__(self):
        return self.session

    def __exit__(self, *exc):
        pass

    def commit(self):
        return "Lease.commit"


def save():
    with Session() as s:
        return s.commit()


def save_inherited():
    with AuditedSession() as s:
        return s.commit()


async def save_async():
    async with AsyncSession() as s:
        return s.commit()


def save_unproven():
    with Lease() as s:
        return s.commit()
`,
    },
    verify: checkMethodCalls({
      save: ['Session.commit'],
      save_inherited: ['AuditedSession.commit'],
      save_async: ['AsyncSession.commit'],
      save_unproven: [],
    }),
  },
  {
    name: 'types the target for every form of manager expression',
    id: 'inline/with-manager-expressions',
    files: {
      'db.py': `class Session:
    def commit(self):
        return "Session.commit"


class Pool:
    def __enter__(self) -> Session:
        return Session()

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Pool.commit"


class Opaque:
    def __enter__(self):
        return make_session()

    def __exit__(self, *exc):
        pass

    def commit(self):
        return "Opaque.commit"


def make_session() -> Session:
    return Session()


def make_pool() -> Pool:
    return Pool()
`,
      'app.py': `import db
from db import Opaque, Pool, make_pool


class Service:
    pool: Pool

    def __init__(self):
        self.pool = Pool()

    def open_pool(self) -> Pool:
        return self.pool

    def save_field(self):
        with self.pool as s:
            return s.commit()

    def save_method(self):
        with self.open_pool() as s:
            return s.commit()


def save_factory():
    with make_pool() as s:
        return s.commit()


def save_module_class():
    with db.Pool() as s:
        return s.commit()


def save_parameter(pool: Pool):
    with pool as s:
        return s.commit()


def save_local():
    pool = Pool()
    with pool as s:
        return s.commit()


def save_parenthesized():
    with (Pool() as s):
        return s.commit()


def save_second_item(pool: Pool):
    with pool as first, Pool() as s:
        return s.commit()


def save_after_body():
    with Pool() as s:
        pass
    return s.commit()


def save_over_manager(s: Pool):
    with s as s:
        return s.commit()


def save_opaque():
    with Opaque() as s:
        return s.commit()
`,
    },
    verify: checkMethodCalls({
      save_field: ['Session.commit'],
      save_method: ['Service.open_pool', 'Session.commit'],
      save_factory: ['Session.commit'],
      save_module_class: ['Session.commit'],
      save_parameter: ['Session.commit'],
      save_local: ['Session.commit'],
      save_parenthesized: ['Session.commit'],
      save_second_item: ['Session.commit'],
      save_after_body: ['Session.commit'],
      save_over_manager: ['Session.commit'],
      save_opaque: [],
    }),
  },
  {
    name: 'types the target of a generator-based manager by the value it yields',
    id: 'inline/with-generator-manager',
    files: {
      'db.py': `import contextlib
from contextlib import asynccontextmanager, contextmanager as managed
from typing import AsyncIterator, Generator, Iterator


class Session:
    def commit(self):
        return "Session.commit"


class Pool:
    def __enter__(self) -> Session:
        return Session()

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Pool.commit"


@managed
def session_scope() -> Iterator[Session]:
    yield Session()


@contextlib.contextmanager
def pool_scope() -> Generator[Pool, None, None]:
    yield Pool()


@asynccontextmanager
async def async_scope() -> AsyncIterator["Session"]:
    yield Session()


class Database:
    @managed
    def session(self) -> Iterator[Session]:
        yield Session()


@managed
def later_scope() -> "Iterator[LaterSession]":
    yield LaterSession()


class LaterSession:
    def commit(self):
        return "LaterSession.commit"
`,
      'app.py': `import db
from db import Database, async_scope, later_scope, pool_scope, session_scope


def save_scope():
    with session_scope() as s:
        return s.commit()


def save_pool_scope():
    with pool_scope() as s:
        return s.commit()


async def save_async_scope():
    async with async_scope() as s:
        return s.commit()


def save_module_scope():
    with db.session_scope() as s:
        return s.commit()


def save_method_scope(database: Database):
    with database.session() as s:
        return s.commit()


def save_stored_scope():
    scope = session_scope()
    with scope as s:
        return s.commit()


def save_later_scope():
    with later_scope() as s:
        return s.commit()
`,
    },
    verify: checkMethodCalls({
      save_scope: ['Session.commit'],
      save_pool_scope: ['Pool.commit'],
      save_async_scope: ['Session.commit'],
      save_module_scope: ['Session.commit'],
      save_method_scope: ['Database.session', 'Session.commit'],
      save_stored_scope: ['Session.commit'],
      save_later_scope: ['LaterSession.commit'],
    }),
  },
  {
    name: 'leaves a list or a coroutine from a module-qualified call untyped',
    id: 'inline/module-call-assignments',
    files: {
      'db.py': `class Session:
    def append(self, record):
        return "Session.append"

    def close(self):
        return "Session.close"


class Pool:
    def open_all(self) -> list[Session]:
        return [Session()]

    async def open_later(self) -> Session:
        raise ConnectionError
`,
      'app.py': `import db


def extend_sessions():
    sessions = db.Pool().open_all()
    sessions.append(db.Session())


def cancel_opening():
    opening = db.Pool().open_later()
    opening.close()
`,
    },
    verify: checkMethodCalls({
      extend_sessions: ['Pool.open_all'],
      cancel_opening: ['Pool.open_later'],
    }),
  },
  {
    name: 'types each call by the binding that precedes it when a target reuses a name',
    id: 'inline/with-reused-target',
    files: {
      'db.py': `class Session:
    def __enter__(self) -> "Session":
        return self

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Session.commit"


class Pool:
    def __enter__(self) -> Session:
        return Session()

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "Pool.commit"


class AuditedSession:
    def __enter__(self) -> "AuditedSession":
        return self

    def __exit__(self, *exc) -> None:
        pass

    def commit(self):
        return "AuditedSession.commit"
`,
      'app.py': `from db import AuditedSession, Pool, Session


def save_twice():
    with AuditedSession() as s:
        s.commit()
    with Session() as s:
        s.commit()


def save_before():
    s = Pool()
    s.commit()
    with Session() as s:
        s.commit()


def save_after():
    with Session() as s:
        s.commit()
    s = Pool()
    s.commit()


def save_loop(pools: list[Pool]):
    for s in pools:
        s.commit()
    with Session() as s:
        s.commit()


def save_over_local():
    s = Pool()
    with s as s:
        s.commit()


def save_in_closure():
    s = Pool()
    with Session() as s:
        def save_captured():
            s.commit()
        save_captured()
`,
    },
    verify: checkMethodCalls({
      save_twice: ['AuditedSession.commit', 'Session.commit'],
      save_before: ['Pool.commit', 'Session.commit'],
      save_after: ['Pool.commit', 'Session.commit'],
      save_loop: ['Pool.commit', 'Session.commit'],
      save_over_local: ['Session.commit'],
      save_captured: ['Session.commit'],
    }),
  },
  {
    name: 'keeps a target reused inside a branch away from the calls outside it',
    id: 'inline/with-branch-reused-target',
    files: {
      'db.py': `class Session:
    def commit(self):
        return "Session.commit"

    def flush(self):
        return "Session.flush"


class Audit:
    def commit(self):
        return "Audit.commit"

    def flush(self):
        return "Audit.flush"


class Pool:
    def __enter__(self) -> Session:
        return Session()

    def __exit__(self, *exc) -> None:
        pass


class AuditPool:
    def __enter__(self) -> Audit:
        return Audit()

    def __exit__(self, *exc) -> None:
        pass
`,
      'app.py': `from db import AuditPool, Pool


def save_else(audited):
    with Pool() as s:
        if audited:
            with AuditPool() as s:
                return s.commit()
        else:
            return s.flush()


def save_case(mode):
    with Pool() as s:
        match mode:
            case "audited":
                with AuditPool() as s:
                    return s.commit()
            case _:
                return s.flush()


def save_after_return(audited):
    with Pool() as s:
        if audited:
            with AuditPool() as s:
                s.commit()
            return None
        return s.flush()


def save_after_join(audited):
    with Pool() as s:
        if audited:
            with AuditPool() as s:
                s.commit()
        return s.flush()


class Report:
    for audited in (True, False):
        with Pool() as s:
            if audited:
                with AuditPool() as s:
                    s.commit()
            else:
                s.flush()


for audited in (True, False):
    with Pool() as s:
        if audited:
            with AuditPool() as s:
                s.commit()
        else:
            s.flush()
`,
    },
    verify: checkMethodCalls({
      save_else: ['Audit.commit', 'Session.flush'],
      save_case: ['Audit.commit', 'Session.flush'],
      save_after_return: ['Audit.commit', 'Session.flush'],
      save_after_join: ['Audit.commit'],
      Report: ['Audit.commit', 'Session.flush'],
      'app.py': ['Audit.commit', 'Session.flush'],
    }),
  },
]);
