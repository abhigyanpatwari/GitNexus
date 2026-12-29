from pathlib import Path
import sys

root = Path(sys.path[0])

from importlib import import_module
sys.path.insert(0, str(root.parent))
model = import_module(root.name + '.models.user')
service = import_module(root.name + '.services.auth')
helpers = import_module(root.name + '.utils.helpers')
user = model.User()
service.AuthService().authenticate(user)
helpers.process_model(user)
