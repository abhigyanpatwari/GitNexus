import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getRelationships, useFixture, type PipelineResult } from '../support/fixtures.js';
import { ordered } from '../support/ordered.mjs';

const JOBS = `class Job:
    def remove(self, other=None): return 'Job.remove'
    def clear(self): return 'Job.clear'
    def count(self, other=None): return 'Job.count'
    def title(self): return 'Job.title'
    def save(self): return 'Job.save'
    def __next__(self): return 'Job.__next__'

class Queue:
    def first(self) -> Job:
        return Job()

    def pending(self) -> list[Job]:
        return [Job()]

    def save(self): return 'Queue.save'

def load() -> list[Job]:
    return [Job()]
`;

function callersOf(graph: PipelineResult, method: string): string[] {
  return ordered(
    getRelationships(graph, 'CALLS')
      .filter((edge) => edge.target === method && edge.targetFilePath === 'jobs.py')
      .map((edge) => edge.source),
  );
}

describe('Python calls on a container', () => {
  const fixture = useFixture(
    'inline/container-own-methods',
    {
      'jobs.py': JOBS,
      'app.py': `import typing
from collections import OrderedDict
from typing import Dict, Iterator, List, Optional, Sequence, Set
from jobs import Job, Queue, load

def remove_first_job():
    job = Queue().first()
    return job.remove()
def drop_from_list():
    jobs = Queue().pending()
    jobs.remove(jobs[0])
def drop_from_parameter(jobs: list[Job]): jobs.remove(jobs[0])

def clear_job(job: Job): job.clear()
def clear_list(jobs: list[Job]): jobs.clear()
def clear_set(jobs: set[Job]): jobs.clear()
def clear_dict(jobs: dict[str, Job]): jobs.clear()
def clear_ordered(jobs: OrderedDict[str, Job]): jobs.clear()
def clear_typing_list(jobs: List[Job]): jobs.clear()
def clear_typing_set(jobs: Set[Job]): jobs.clear()
def clear_typing_dict(jobs: Dict[str, Job]): jobs.clear()
def clear_qualified(jobs: typing.List[Job]): jobs.clear()
def clear_quoted(jobs: "list[Job]"): jobs.clear()
def clear_optional(jobs: Optional[list[Job]]): jobs.clear()
def clear_nullable(jobs: list[Job] | None): jobs.clear()
def clear_variable():
    jobs: list[Job] = [Job()]
    jobs.clear()
def clear_copy(jobs: list[Job]):
    copy = jobs
    copy.clear()
def clear_result(queue: Queue): queue.pending().clear()
def clear_function_result(): load().clear()

class Board:
    jobs: list[Job]
    def __init__(self): self.jobs = [Job()]
    def clear_field(self): self.jobs.clear()

def count_job(job: Job): job.count()
def count_tuple(jobs: tuple[Job]): jobs.count(None)
def count_sequence(jobs: Sequence[Job]): jobs.count(None)
def advance_job(job: Job): job.__next__()
def advance_iterator(jobs: Iterator[Job]): jobs.__next__()
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('never links them to the methods of its items', () => {
    const graph = fixture();
    assert.deepEqual(callersOf(graph, 'remove'), ['remove_first_job']);
    assert.deepEqual(callersOf(graph, 'clear'), ['clear_job']);
    assert.deepEqual(callersOf(graph, 'count'), ['count_job']);
    assert.deepEqual(callersOf(graph, '__next__'), ['advance_job']);
  });
});

describe('Python calls on an item taken from a container', () => {
  const fixture = useFixture(
    'inline/container-items',
    {
      'jobs.py': JOBS,
      'app.py': `from collections import OrderedDict
from typing import Iterator, List
import jobs as models
from jobs import Job, Queue, load

def list_index(jobs: list[Job]): jobs[0].save()
def dict_index(jobs: dict[str, Job]): jobs["a"].save()
def list_loop(jobs: list[Job]):
    for job in jobs: job.save()
def typing_list_loop(jobs: List[Job]):
    for job in jobs: job.save()
def set_loop(jobs: set[Job]):
    for job in jobs: job.save()
def iterator_loop(jobs: Iterator[Job]):
    for job in jobs: job.save()
def nullable_loop(jobs: list[Job] | None):
    for job in jobs: job.save()
def quoted_loop(jobs: "list[Job]"):
    for job in jobs: job.save()
def variable_loop():
    jobs: list[Job] = [Job()]
    for job in jobs: job.save()
def copied_loop(jobs: list[Job]):
    copy = jobs
    for job in copy: job.save()
def copied_item(jobs: list[Job]):
    for job in jobs:
        current = job
        current.save()
def result_loop():
    for job in load(): job.save()
def result_variable_loop():
    jobs = load()
    for job in jobs: job.save()
def nested_loop(rows: list[list[Job]]):
    for row in rows:
        for job in row: job.save()
def rebound_parameter(job: Queue, jobs: list[Job]):
    job.save()
    for job in jobs: job.save()
def enumerate_loop(jobs: list[Job]):
    for i, job in enumerate(jobs): job.save()
def items_loop(jobs: dict[str, Job]):
    for key, job in jobs.items(): job.save()
def enumerated_items_loop(jobs: dict[str, Job]):
    for i, (key, job) in enumerate(jobs.items()): job.save()
def values_loop(jobs: OrderedDict[str, Job]):
    for job in jobs.values(): job.save()
def key_loop(jobs: dict[Job, str]):
    for job in jobs: job.save()
def qualified_loop(jobs: list[models.Job]):
    for job in jobs: job.save()
def later_loop(jobs: "list[Later]"):
    for job in jobs: job.save()
class Later(Job): pass

def print_names(jobs: dict[str, Job]):
    for name in jobs: name.title()
def enumerate_names(jobs: dict[str, Job]):
    for i, name in enumerate(jobs): name.title()
def title_job(job: Job): job.title()

def method_result_loop(queue: Queue):
    jobs = queue.pending()
    for job in jobs: job.save()
class Worker:
    def __init__(self, queue: Queue): self.queue = queue
    def field_result_loop(self):
        jobs = self.queue.pending()
        for job in jobs: job.save()

try:
    from collections.abc import Iterable
except ImportError:
    from typing import Iterable
def conditional_import_loop(jobs: Iterable[Job]):
    for job in jobs: job.save()
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('links them to the methods of the item', () => {
    assert.deepEqual(
      callersOf(fixture(), 'save'),
      ordered([
        'list_index',
        'dict_index',
        'list_loop',
        'typing_list_loop',
        'set_loop',
        'iterator_loop',
        'nullable_loop',
        'quoted_loop',
        'variable_loop',
        'copied_loop',
        'copied_item',
        'result_loop',
        'result_variable_loop',
        'nested_loop',
        'rebound_parameter',
        'rebound_parameter',
        'enumerate_loop',
        'items_loop',
        'enumerated_items_loop',
        'values_loop',
        'key_loop',
        'qualified_loop',
        'later_loop',
        'method_result_loop',
        'field_result_loop',
        'conditional_import_loop',
      ]),
    );
  });

  it('gives a loop over a dict the type of its keys', () => {
    assert.deepEqual(callersOf(fixture(), 'title'), ['title_job']);
  });
});

describe('Python loops over a field that shares its name with a parameter', () => {
  const fixture = useFixture(
    'inline/container-fields',
    {
      'jobs.py': `class Queued:
    def save(self): return 'Queued.save'

class Pending:
    def save(self): return 'Pending.save'
`,
      'app.py': `from collections import deque
from jobs import Pending, Queued

class Board:
    def __init__(self):
        self.jobs: list[Queued] = [Queued()]

    def save_field(self, jobs: deque[Pending]):
        for job in self.jobs: job.save()

    def save_parameter(self, jobs: deque[Pending]):
        for job in jobs: job.save()

class ArchivedBoard(Board):
    def save_inherited_field(self, jobs: deque[Pending]):
        for job in self.jobs: job.save()

class UntypedBoard:
    def __init__(self):
        self.jobs = [Queued()]

    def save_untyped_field(self, jobs: deque[Pending]):
        for job in self.jobs: job.save()
`,
    },
    { workerPoolSize: 1, skipGraphPhases: true },
  );

  it('types the loop variable by the field, never by the parameter', () => {
    const calls = getRelationships(fixture(), 'CALLS')
      .filter((edge) => edge.target === 'save')
      .map((edge) => `${edge.source} -> ${edge.rel.targetId.replace(/^Method:.*?:|#\d+$/g, '')}`);
    assert.deepEqual(
      ordered(calls),
      ordered([
        'save_field -> Queued.save',
        'save_parameter -> Pending.save',
        'save_inherited_field -> Queued.save',
      ]),
    );
  });
});
