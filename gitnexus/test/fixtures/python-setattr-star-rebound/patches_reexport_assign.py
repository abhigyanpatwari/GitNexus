from builtins import setattr as install
from helpers_assign import *
from dependencies import owner_ReexportAssign

generator = owner_ReexportAssign()
resource = next(generator)
install(resource, "close", lambda: None)
