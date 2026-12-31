"""End-to-end Playwright browser regression suite across desktop, tablet, and phone viewports."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

VIEWPORTS = [1366, 820, 390]


def chromium_executable():
    for candidate in (
        os.environ.get("CHROMIUM_PATH"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("google-chrome"),
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def run_viewport(browser, width: int):
    with tempfile.TemporaryDirectory(prefix=f"pruze-pw-{width}-") as tmp:
        tmp_path = Path(tmp)
        port_file = tmp_path / "port"
        changed_file = tmp_path / "changed"
        env = dict(
            os.environ,
            FIXTURE_PORT_FILE=str(port_file),
            FIXTURE_CHANGED_FILE=str(changed_file),
        )
        server = subprocess.Popen(
            ["node", "--experimental-test-module-mocks", "tests/browser/fixture.mjs"],
            env=env,
        )
        try:
            for _ in range(100):
                if port_file.exists() and port_file.read_text().strip():
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Fixture server did not write port file in time")
            url = "http://127.0.0.1:" + port_file.read_text().strip()
            page = browser.new_page(viewport=dict(width=width, height=844))
            errors = []
            page.on("request", lambda r: errors.append("pixel") if "pixel.invalid" in r.url else None)
            page.on("pageerror", lambda e: errors.append(str(e)))
            cancel = True
            page.on(
                "dialog",
                lambda d: d.dismiss()
                if cancel and "Folder" in d.message
                else d.accept("Digest" if "title" in d.message else "News"),
            )
            page.set_default_timeout(9000)
            page.goto(url)

            def click(name):
                page.get_by_role("button", name=name, exact=True).click()

            def wait(text):
                page.get_by_text(text, exact=True).first.wait_for()

            def refresh():
                with page.expect_response("**/api/articles*"):
                    page.locator("#refreshButton").click()

            # 1. Website follow + delayed request cancellation on Escape
            click("Follow website")
            pending = []
            page.route("**/api/discover?*", lambda route: pending.append(route), times=1)
            page.locator("input[type=url]").fill("https://slow.test")
            with page.expect_request("**/api/discover?*"):
                click("Preview")
            page.keyboard.press("Escape")
            click("Follow website")
            with page.expect_response("**/api/discover?*"):
                pending.pop().fulfill(json={"feeds": [{"title": "Stale", "xmlUrl": "https://slow.test"}]})
            page.wait_for_timeout(100)
            assert page.get_by_text("Follow Stale").count() == 0
            page.locator("input[type=url]").fill("https://fixture.test")

            page.route("**/api/discover?*", lambda route: route.fulfill(json={
                "feeds": [{"title": "RSS", "xmlUrl": "https://fixture.test/feed"}]
            }), times=1)

            # 2. Area selection, follow, redesign failure alert, and repair
            click("Preview")
            click("Choose a page area")
            page.locator("dialog select").select_option("#old")
            click("Preview")
            page.get_by_role("button", name="Follow", exact=True).wait_for()
            page.route("**/api/website", lambda route: pending.append(route), times=1)
            with page.expect_request("**/api/website"):
                click("Follow")
            assert page.locator("dialog[open] input:enabled, dialog[open] select:enabled").count() == 0
            with page.expect_navigation():
                pending.pop().continue_()
            wait("Story")
            changed_file.touch()
            refresh()
            refresh()
            click("Repair Fixture")
            page.locator("dialog select").select_option("#new")
            click("Preview")
            with page.expect_navigation():
                click("Save repair")
            wait("Story")
            assert page.locator("[data-article]").count() == 1
            assert page.request.get(url + "/api/website/alerts").json() == []
            print(f"[{width}px] follow, stale-cancel, refresh, repair passed")

            # 3. Newsletter inbox creation, Escape-during-save guard, address wrapping, dedupe, backfill, revocation
            # Source dialogs must not send shortcuts to the article behind them.
            changes = []
            page.on("request", lambda req: changes.append(req.url) if req.url.endswith("/api/reading-state") else None)
            for name in ("Follow website", "Newsletter inbox"):
                click(name)
                page.get_by_role("button", name="Close", exact=True).focus()
                for key in ("m", "r", "u", "j", "k"):
                    page.keyboard.press(key)
                page.keyboard.press("Escape")
                page.locator("dialog[open]").wait_for(state="hidden")
                assert not changes, changes
            page.evaluate("window.readerMarker = true")
            click("Newsletter inbox")
            page.keyboard.press("Escape")
            page.locator(".newsletter-inbox").wait_for(state="detached")
            click("Newsletter inbox")
            assert page.evaluate("window.readerMarker")
            click("Create local test address")
            cancel = False
            assert page.request.get(url + "/api/newsletters").json() == []
            pending = []
            page.route("**/api/newsletters", lambda route: pending.append(route), times=1)
            click("Create local test address")
            page.get_by_role("button", name="Close").evaluate(
                'e => { if (!e.disabled) throw Error("close enabled during save"); }'
            )
            page.keyboard.press("Escape")
            assert page.locator(".newsletter-inbox").is_visible()
            pending.pop().continue_()
            line = page.get_by_text("Copy now", exact=False)
            line.wait_for()
            address = line.inner_text().split()[-1]
            assert page.get_by_role("button", name="Revoke Digest").is_visible()
            assert page.get_by_role("button", name="Create local test address").is_disabled()
            assert line.evaluate("e => e.scrollWidth <= e.clientWidth"), "address overflowed viewport"

            msg = dict(
                address=address,
                messageId="one",
                subject="Issue",
                html='<p>Welcome</p><img src="https://pixel.invalid/p"><a href="https://example.test/news">Link</a>',
                date=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 1)),
                **{"from": "Editor"},
            )

            def deliver():
                return page.request.post(url + "/api/newsletters/deliver", data=msg).status

            assert deliver() == deliver() == 200
            earlier = dict(msg, messageId="earlier", subject="Archive", date="2025-01-01T00:00:00Z")
            assert page.request.post(url + "/api/newsletters/deliver", data=earlier).status == 200
            with page.expect_navigation():
                page.locator("dialog[open]").get_by_text("Close").click()

            # 4. Article detail visibility, mobile reader Back/Escape, folder backfill
            page.locator("[data-view=all]").click()
            card = page.locator("[data-article]").filter(has_text="Issue")
            card.click()
            assert page.locator('.article-panel a[href="https://example.test/news"]').count() == 1
            assert card.count() == 1
            assert page.locator(".article-panel").is_visible()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "horizontal body overflow"
            if width <= 1100:
                click("Back to list")
                card.click()
                page.keyboard.press("Escape")
                page.locator(".mobile-reader").wait_for(state="hidden")
            assert page.locator("[data-article]").filter(has_text="Archive").count() == 0
            page.locator("[data-folder=News]").click()
            page.locator("[data-article]").filter(has_text="Archive").wait_for()

            click("Newsletter inbox")
            page.get_by_role("button", name="Revoke Digest").wait_for()
            page.route("**/api/newsletters", lambda route: route.fulfill(status=503, json={"error": "Offline"}), times=1)
            click("Revoke Digest")
            page.get_by_text("Could not confirm revocation.", exact=False).wait_for()
            assert page.get_by_role("button", name="Close").is_enabled()
            page.route("**/api/newsletters", lambda route: pending.append(route), times=1)
            with page.expect_request("**/api/newsletters"):
                click("Revoke Digest")
            assert page.get_by_role("button", name="Close").is_disabled()
            page.keyboard.press("Escape")
            assert page.locator(".newsletter-inbox").is_visible()
            pending.pop().continue_()
            wait("Digest · Revoked")
            click("Close")
            click("Newsletter inbox")
            wait("Digest · Revoked")
            msg["messageId"] = "two"
            assert deliver() == 422
            assert not errors, f"Unexpected browser errors: {errors}"
            print(f"[{width}px] newsletter, layout, mobile reader, revocation passed")
            page.close()
        finally:
            server.terminate()
            server.wait()


def main():
    exe = chromium_executable()
    with sync_playwright() as pw:
        launch_kwargs = dict(headless=True)
        if exe:
            launch_kwargs["executable_path"] = exe
        browser = pw.chromium.launch(**launch_kwargs)
        print("Chromium", browser.version)
        try:
            for width in VIEWPORTS:
                run_viewport(browser, width)
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Browser regression failed: {exc}", file=sys.stderr)
        raise
