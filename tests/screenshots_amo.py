"""Screenshots for the addons.mozilla.org listing (not part of the test run).

    UI_VIEWPORT=1280x800 .venv-dev/bin/pytest tests/screenshots_amo.py

writes docs/amo/screenshots/*.png at the size AMO recommends, using the
throwaway test server (no real data) in Playwright's Firefox.
"""

import time
from pathlib import Path

import pytest

from test_ui import fill_login, page, row  # noqa: F401  (page is the fixture)

OUT = Path(__file__).resolve().parent.parent / "docs" / "amo" / "screenshots"


def snap(page, name):  # noqa: F811
    # Let toasts fade and nothing be mid-animation.
    page.wait_for_selector("#toast", state="hidden", timeout=5000)
    page.mouse.move(0, 0)
    time.sleep(0.2)
    OUT.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(OUT / f"{name}.png"))


@pytest.mark.parametrize("page", ["firefox"], indirect=True)
def test_listing_screenshots(page, sftp_server):  # noqa: F811
    fill_login(page, sftp_server)
    page.click("#btn-connect")
    page.wait_for_selector("#key-dialog[open]")
    snap(page, "4-host-key")
    page.click("#key-continue")
    page.wait_for_selector(row(page, "docs"))
    page.click(row(page, "big.bin"))
    snap(page, "1-files")

    page.dblclick(row(page, "docs"))
    page.dblclick(row(page, "readme.txt"))
    page.wait_for_selector("#preview-body pre")
    page.click("#preview-edit")
    snap(page, "2-edit")
    page.click("#preview-close")

    page.click(".tabs button[data-tab=server]")
    snap(page, "3-server")

    page.context.add_init_script("window.__nativeError = 'No such native application sftp_browser_host'")
    page.reload()
    page.wait_for_selector("#setup:not([hidden])")
    snap(page, "5-setup")
