"""Sign in to Django's admin the way a browser does, with an Origin header and the CSRF cookie."""

import re
import socket
import sys
import time
from urllib.parse import urlencode
from urllib.request import HTTPCookieProcessor, Request, build_opener

for _ in range(100):
    try:
        socket.create_connection(("127.0.0.1", 8000), 1).close()
        break
    except OSError:
        time.sleep(0.2)
site = sys.argv[1].rstrip("/")
browser = build_opener(HTTPCookieProcessor())
with browser.open(f"{site}/admin/login/") as page:
    token = re.search(r'name="csrfmiddlewaretoken" value="([^"]+)"', page.read().decode())[1]
form = urlencode(
    {"username": "dev", "password": "dev-password", "csrfmiddlewaretoken": token, "next": "/admin/"}
).encode()
with browser.open(Request(f"{site}/admin/login/", data=form, headers={"Origin": site})) as response:
    assert response.geturl() == f"{site}/admin/", response.geturl()
