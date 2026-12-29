from builtins import setattr
from dependencies import owner_AfterCall

generator = owner_AfterCall()
resource = next(generator)
setattr(resource, "close", lambda: None)
from helpers import *
