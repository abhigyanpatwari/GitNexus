# CPython oracle (python3.13 run.py). helpers is indexed but star-imports os.path, which is outside the index and binds no next. The index cannot prove that.
import inspect

import patches

assert type(patches.value).__name__ == "Subject"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_SUSPENDED
print("ok")
