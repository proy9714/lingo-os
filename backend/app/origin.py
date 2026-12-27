"""Only this app's own pages may use its API, not other websites open in the same browser.

The app answers on this computer only (127.0.0.1), but so does the browser every website runs in. Two checks, on every
request:

  Host    the name the page asked for. A website can point its own name at 127.0.0.1 and then read the answers as its
          own ("DNS rebinding"); such a request still carries the website's name. Allowed: localhost, any plain IP
          address (that trick needs a name), the host the app was told to answer on, and LINGO_ALLOWED_HOSTS.
  Origin  the page that sent it. A website can send a form or a file here without being able to read the answer, which
          is enough to change something. Allowed: this app's own pages, and pages of this computer (the development
          server, http://localhost:5173). Browsers leave Origin out of pictures and links but say "cross-site" in
          Sec-Fetch-Site, so the API refuses those too; a link from elsewhere to the app itself still opens it.

Programs that aren't browsers (the command line, a paired phone through app/sync/listener.py) send neither header.
"""

from __future__ import annotations

import ipaddress
import os
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


def _hostname(netloc: str) -> str:
    """The name in "name:port", lower case; "" when it can't be read."""
    try:
        return (urlsplit(f"//{netloc}").hostname or "").rstrip(".")
    except ValueError:
        return ""


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return False
    return True


def _this_computer(host: str) -> bool:
    return host == "localhost" or (_is_ip(host) and ipaddress.ip_address(host).is_loopback)


class OwnPagesOnly:
    def __init__(self, app: ASGIApp, host: str = "127.0.0.1") -> None:
        self.app = app
        extra = os.environ.get("LINGO_ALLOWED_HOSTS", "").split(",")
        self.names = {name.strip().lower() for name in ("localhost", host, *extra) if name.strip()}

    def refusal(self, scope: Scope) -> str | None:
        headers = Headers(scope=scope)
        asked = headers.get("host", "")
        name = _hostname(asked)
        if name not in self.names and not _is_ip(name):
            return "Lingo OS doesn't answer to that address. Open it at http://127.0.0.1 with its port, or add the name to LINGO_ALLOWED_HOSTS in .env."
        origin = headers.get("origin")
        if origin is not None:
            netloc = origin.partition("://")[2]
            if netloc.lower() != asked.lower() and not _this_computer(_hostname(netloc)):
                return "Another website asked for this, so Lingo OS refused."
        elif scope["path"].startswith("/api") and headers.get("sec-fetch-site") == "cross-site":
            return "Another website asked for this, so Lingo OS refused."
        return None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and (why := self.refusal(scope)):
            await JSONResponse({"detail": why}, status_code=403)(scope, receive, send)
            return
        await self.app(scope, receive, send)
