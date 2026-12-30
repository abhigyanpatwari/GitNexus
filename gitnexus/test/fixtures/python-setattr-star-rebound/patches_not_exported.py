from builtins import setattr
from unrelated import *
from dependencies import owner_NotExported

generator = owner_NotExported()
resource = next(generator)
setattr(resource, "close", lambda: None)
