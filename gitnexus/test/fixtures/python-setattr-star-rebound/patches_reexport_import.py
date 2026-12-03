from builtins import setattr as install
from helpers_import import *
from dependencies import owner_ReexportImport

generator = owner_ReexportImport()
resource = next(generator)
install(resource, "close", lambda: None)
