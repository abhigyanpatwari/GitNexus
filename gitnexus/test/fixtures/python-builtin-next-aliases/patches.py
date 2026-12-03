from builtins import next as get_next
import builtins as b
from dependencies import owner_Aliased, owner_Namespaced, owner_Copied, owner_Walrus

aliased_generator = owner_Aliased()
aliased = get_next(aliased_generator)
aliased.close = lambda: None
namespaced_generator = owner_Namespaced()
namespaced = b.next(namespaced_generator)
namespaced.close = lambda: None
step = next
copied_generator = owner_Copied()
copied = step(copied_generator)
copied.close = lambda: None
walrus_generator = owner_Walrus()
if (advance := next):
    walrus = advance(walrus_generator)
    walrus.close = lambda: None
