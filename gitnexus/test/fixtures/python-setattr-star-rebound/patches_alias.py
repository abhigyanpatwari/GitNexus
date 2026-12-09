from builtins import setattr as install
from helpers import *
from dependencies import owner_Alias

generator = owner_Alias()
resource = next(generator)
install(resource, "close", lambda: None)
