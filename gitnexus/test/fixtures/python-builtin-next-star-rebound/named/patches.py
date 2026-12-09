from builtins import next
from helpers import *
from dependencies import owner_Rebound

generator = owner_Rebound()
value = next(generator)
value.close = lambda: None
