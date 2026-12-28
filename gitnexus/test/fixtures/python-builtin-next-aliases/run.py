# CPython oracle for this fixture (python3.13 run.py): each spelling in
# patches.py is builtins.next, so the patched generators' finally blocks run the
# replacement, while owner_Untouched still runs its declared close.
import builtins

import dependencies
import patches

assert patches.get_next is patches.b.next is patches.step is patches.advance is builtins.next
for name in ("aliased", "namespaced", "copied", "walrus"):
    getattr(patches, name + "_generator").close()
    # patches.py set an instance `close` no-op, so the finally block never runs Class.close.
    assert not hasattr(getattr(patches, name), "closed"), name
generator = dependencies.owner_Untouched()
resource = next(generator)
generator.close()
assert resource.closed
print("ok")
