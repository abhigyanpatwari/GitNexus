from builtins import setattr as install
from dependencies import owner_ConditionalStar

if __name__ == "never":
    from helpers import *

generator = owner_ConditionalStar()
resource = next(generator)
install(resource, "close", lambda: None)
