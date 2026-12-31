from pathlib import Path
import sys

root = Path(sys.path[0])
sys.path[:0] = [str(root / 'a'), str(root / 'backend')]
from a.b.c.deep import render_price
from services.auth import get_remaining_slots
assert render_price(2) == 'USD 2.00'
assert get_remaining_slots({}, 'read', 0) == float('inf')
assert get_remaining_slots({'read': 3}, 'read', 1) == 2
