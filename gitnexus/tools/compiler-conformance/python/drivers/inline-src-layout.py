from pathlib import Path
import sys

root = Path(sys.path[0])
sys.path[:0] = [str(root / 'src'), str(root / 'tests')]
from mypkg.inside import use_inside
from scripts.run import main
from test_core import test_compute
use_inside()
test_compute()
main()
