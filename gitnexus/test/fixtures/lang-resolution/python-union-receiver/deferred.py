from __future__ import annotations
from typing import Union
from guards import A, B


def deferred_shadow(x: Union[A, B]): return x.count(2)
Union = tuple


from typing import Optional
from guards import Pairs


def deferred_optional(x: Optional[A | B]): return x.go()
Optional = Pairs
