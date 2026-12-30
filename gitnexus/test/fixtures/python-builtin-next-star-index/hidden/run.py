# CPython oracle (python3.13 run.py). helpers defines next but __all__ leaves it out of the star import, so next is still builtins.next.
import inspect

import patches

assert type(patches.value).__name__ == "Subject"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_SUSPENDED
print("ok")
