# CPython oracle (python3.13 run.py). helpers binds next through globals(), so the generator never starts. The index cannot see it.
import inspect

import patches

assert type(patches.value).__name__ == "Decoy"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_CREATED
print("ok")
