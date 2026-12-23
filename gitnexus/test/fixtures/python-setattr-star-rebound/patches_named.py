from builtins import setattr
from helpers import *
from dependencies import owner_Named

generator = owner_Named()
resource = next(generator)
setattr(resource, "close", lambda: None)
