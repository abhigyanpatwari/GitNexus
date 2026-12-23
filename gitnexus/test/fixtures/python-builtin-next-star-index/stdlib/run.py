# CPython oracle (python3.13 run.py). os.path is outside the index and happens to bind no next. The index cannot know that, so the write stays unresolved.
import inspect

import patches

assert type(patches.value).__name__ == "Subject"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_SUSPENDED
print("ok")
