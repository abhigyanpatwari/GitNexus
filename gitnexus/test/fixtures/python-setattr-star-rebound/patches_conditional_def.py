from builtins import setattr as install
from helpers_conditional import *
from dependencies import owner_ConditionalDef

generator = owner_ConditionalDef()
resource = next(generator)
install(resource, "close", lambda: None)
