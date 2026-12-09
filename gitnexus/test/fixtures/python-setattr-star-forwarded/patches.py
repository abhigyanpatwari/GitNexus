from builtins import setattr as install
from helpers import *
from dependencies import owner_Forwarded

generator = owner_Forwarded()
resource = next(generator)
install(resource, "close", lambda: None)
