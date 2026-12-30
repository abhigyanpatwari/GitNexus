from pathlib import Path
import sys

root = Path(sys.path[0])

from importlib import import_module
sys.path.insert(0, str(root.parent))
model = import_module(root.name + '.models.handler')
service = import_module(root.name + '.services.user_handler')
assert service.UserHandler.__base__ is model.Handler
