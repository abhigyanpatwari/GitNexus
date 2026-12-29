from builtins import next as get_next; from helpers import *
from dependencies import owner_Rebound

generator = owner_Rebound()
value = get_next(generator)
value.close = lambda: None
