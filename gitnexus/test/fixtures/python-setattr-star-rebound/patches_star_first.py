from helpers import *
from builtins import setattr
from dependencies import owner_StarFirst

generator = owner_StarFirst()
resource = next(generator)
setattr(resource, "close", lambda: None)
