"""Container probes. Worker health reflects this process, not another replica."""

import sys
import time
from pathlib import Path
from urllib.request import urlopen

if sys.argv[1] == "worker":
    stamp = Path("/tmp/fitduel-worker.ok")
    ok = stamp.is_file() and 0 <= time.time() - stamp.stat().st_mtime < 10
else:
    with urlopen("http://127.0.0.1:8000/api/v1/health/ready", timeout=7) as response:
        ok = response.status == 200
sys.exit(0 if ok else 1)
