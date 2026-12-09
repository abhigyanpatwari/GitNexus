# CPython oracle (python3.13 run.py). The star import binds no next, so next is builtins.next and the write lands on the Subject the generator yielded.
import inspect

import patches

assert type(patches.value).__name__ == "Subject"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_SUSPENDED
print("ok")
