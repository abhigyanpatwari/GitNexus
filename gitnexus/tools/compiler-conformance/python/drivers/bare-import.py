from pathlib import Path
import sys

root = Path(sys.path[0])
sys.path[:0] = [str(root / 'services')]
from auth import authenticate
authenticate()
