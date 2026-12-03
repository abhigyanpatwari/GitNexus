from builtins import setattr as install
from helpers_redefined import *
from dependencies import owner_Redefined

generator = owner_Redefined()
resource = next(generator)
install(resource, "close", lambda: None)
