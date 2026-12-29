from os.path import *
from dependencies import owner_Subject

generator = owner_Subject()
value = next(generator)
value.close = lambda: None
