"""Follow FastAPI's trailing-slash redirect and compare the URL it generates with the public one."""

import json
import socket
import sys
import time
from urllib.request import urlopen

for _ in range(100):
    try:
        socket.create_connection(("127.0.0.1", 8000), 1).close()
        break
    except OSError:
        time.sleep(0.2)
site = sys.argv[1].rstrip("/")
with urlopen(f"{site}/items") as response:
    assert response.geturl() == f"{site}/items/", response.geturl()
    assert json.load(response) == {"url": f"{site}/items/"}
