from pathlib import Path
import sys

root = Path(sys.path[0])
sys.path[:0] = [str(root / 'backend')]
from routers import cron
from auth_utils import get_org_id_from_header
get_org_id_from_header({'x-org-id': 'test'})
cron.handler_a()
cron.handler_a('expected')
cron.handler_b()
cron.handler_c()
