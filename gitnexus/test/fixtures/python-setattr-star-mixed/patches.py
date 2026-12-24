from builtins import setattr
from helpers_value import *
from helpers_patch import *
from dependencies import owner_Apparent, owner_Other

apparent_generator = owner_Apparent()
apparent = next(apparent_generator)
setattr(apparent, "close", lambda: None)
other_generator = owner_Other()
other = next(other_generator)
