"""Other websites open in the same browser can't use the app (app/origin.py)."""

from __future__ import annotations

import pytest

from app.origin import OwnPagesOnly

OWN = "127.0.0.1:8787"


@pytest.mark.parametrize("headers", [
    {},  # the command line, or a page's own GET
    {"origin": f"http://{OWN}", "sec-fetch-site": "same-origin"},
    {"host": "localhost:8787", "origin": "http://localhost:8787"},
    {"origin": "http://localhost:5173"},  # npm run dev: Vite passes the request on under the API's own address
    {"host": "[::1]:8787", "origin": "http://[::1]:8787"},
    {"host": "192.168.1.20:8787", "origin": "http://192.168.1.20:8787"},  # LINGO_HOST=0.0.0.0, opened by address
])
def test_the_apps_own_pages_are_answered(client, headers) -> None:
    assert client.get("/api/settings", headers=headers).status_code == 200


@pytest.mark.parametrize("headers", [
    {"host": "evil.example:8787"},  # its own name pointed at this computer
    {"host": "evil.example:8787", "origin": "http://evil.example:8787", "sec-fetch-site": "same-origin"},
    {"host": "localhost.evil.example"},
    {"host": ""},
    {"origin": "https://evil.example"},
    {"origin": "http://localhost.evil.example"},
    {"origin": "http://192.168.1.99"},
    {"origin": "null"},
    {"sec-fetch-site": "cross-site"},  # a picture or a link: no Origin
])
def test_other_websites_are_refused(client, headers) -> None:
    answer = client.get("/api/settings", headers=headers)
    assert answer.status_code == 403 and "Lingo OS" in answer.json()["detail"]


def test_another_website_cannot_replace_your_data(client, cfg) -> None:
    from app.services import backup

    file = backup.export(cfg).read_bytes()
    before = {p.name for p in (cfg.data_dir / "backups").iterdir()}
    answer = client.post("/api/data/import", files={"file": ("x.lingo", file)}, headers={"origin": "https://evil.example"})
    assert answer.status_code == 403
    assert {p.name for p in (cfg.data_dir / "backups").iterdir()} == before  # nothing was restored


def test_names_you_allow_are_answered(monkeypatch) -> None:
    def refused(guard: OwnPagesOnly, host: str) -> bool:
        return guard.refusal({"type": "http", "path": "/api/settings", "headers": [(b"host", host.encode())]}) is not None

    assert refused(OwnPagesOnly(None), "my-pc:8787")
    assert not refused(OwnPagesOnly(None, host="my-pc"), "MY-PC:8787")
    monkeypatch.setenv("LINGO_ALLOWED_HOSTS", "nas, My-PC")
    assert not refused(OwnPagesOnly(None), "my-pc:8787") and not refused(OwnPagesOnly(None), "nas")


def test_a_link_from_elsewhere_still_opens_the_app(client) -> None:
    assert client.get("/", headers={"sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate"}).status_code != 403
