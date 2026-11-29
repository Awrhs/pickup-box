#!/usr/bin/env python3
"""Browser end-to-end test of the web UI with Playwright (Chromium).

Sender on an emulated iPhone logs in, picks files (one larger than the 8 MiB
upload chunk), sends them; recipient on an emulated Android phone enters the
pickup code, sees previews, downloads the zip; sender revokes from /me.

  pip install playwright && python -m playwright install --with-deps chromium
  python3 tools/browser_test.py --base http://127.0.0.1 --password PW
"""
import argparse
import os
import re
import struct
import sys
import tempfile
import zipfile
import zlib

from playwright.sync_api import expect, sync_playwright


def png(path, w=64, h=48):
    raw = b"".join(b"\x00" + b"".join(bytes([x * 4 % 256, y * 5 % 256, 200]) for x in range(w)) for y in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def wait_js(page, expr, timeout=60):
    """Poll a predicate from Python. page.wait_for_function() falls back to
    eval() inside the page when the first check fails, which our strict CSP
    (no 'unsafe-eval') rightly blocks; page.evaluate() is not affected."""
    import time
    end = time.time() + timeout
    while time.time() < end:
        if page.evaluate(expr):
            return
        time.sleep(0.25)
    raise AssertionError("timed out waiting for: " + expr)


def read(path):
    with open(path, "rb") as f:
        return f.read()


def shares_count(page, base, password):
    r = page.request.get(base + "/api/shares?limit=200", headers={"Authorization": "Bearer " + password})
    return len(r.json()["shares"])


def start_send(page, base, files, live=False, e2e=False, query=""):
    page.goto(base + "/" + query)
    expect(page.locator("#composer")).to_be_visible()
    page.set_input_files("#files", files)
    if live:
        page.check("#live-mode")
    if e2e:
        page.check("#e2e-mode")
    else:
        page.uncheck("#e2e-mode")
    page.click("#start")


def wait_decrypted(rp):
    expect(rp.locator("#e2e-status")).to_contain_text("已在本机解密", timeout=120_000)


def download_row(rp, name, label):
    with rp.expect_download() as dl:
        rp.locator(".file-row", has_text=name).locator("button", has_text=label).click()
    return dl.value


def encryption_and_live(p, browser, args, page, photo, note, big, ctx_kwargs, errors):
    base, pw = args.base, args.password
    page.on("console", lambda m: m.text.startswith("[live]") and print("   ", m.text))

    # ---- end-to-end encrypted share (server stores ciphertext only) -------
    start_send(page, base, [photo, note], e2e=True)
    expect(page.locator(".result .link a")).to_be_visible(timeout=120_000)
    link = page.get_attribute(".result .link a", "href")
    assert "#k=" in link, link
    r = page.request.get(base + "/api/shares?limit=1", headers={"Authorization": "Bearer " + pw})
    sid = r.json()["shares"][0]["id"]
    info = page.request.get(base + "/api/shares/%d" % sid, headers={"Authorization": "Bearer " + pw}).json()
    assert info["encrypted"] is True, info
    names = [f["name"] for f in info["files"]]
    assert names == ["0.manifest", "1.bin", "2.bin"], names  # real names never reach the server
    ctx = browser.new_context(**ctx_kwargs("Pixel 7"))
    rp = ctx.new_page()
    rp.on("pageerror", lambda e: errors.append(str(e)))
    rp.goto(link)
    wait_decrypted(rp)
    expect(rp.locator("#e2e-files")).to_contain_text("note.txt")
    wait_js(rp, "() => { const i = document.querySelector('#e2e-files img.e2e-thumb');"
                " return !!(i && i.complete && i.naturalWidth > 0); }")
    d = download_row(rp, "note.txt", "下载")
    assert d.suggested_filename == "note.txt" and read(d.path()) == read(note)
    d = download_row(rp, os.path.basename(photo), "下载")
    assert read(d.path()) == read(photo)
    rp.screenshot(path=f"{args.shots}/6-e2e.png", full_page=True)
    rp.goto(link.split("#")[0])          # without the key
    expect(rp.locator("#e2e-status")).to_contain_text("完整链接")
    ctx.close()
    print("encrypted share ok")

    if not page.evaluate("() => !!window.RTCPeerConnection"):
        raise AssertionError(args.browser + " has no WebRTC: live transfer cannot be tested")

    # ---- live transfer: direct (WebRTC), nothing stored on the server ------
    before = shares_count(page, base, pw)
    start_send(page, base, [note, big], live=True)
    expect(page.locator("#live-panel .code")).to_be_visible(timeout=30_000)
    code = page.inner_text("#live-panel .code").strip()
    page.screenshot(path=f"{args.shots}/7-live-waiting.png", full_page=True)
    ctx = browser.new_context(**ctx_kwargs("Pixel 7"))
    rp = ctx.new_page()
    rp.on("pageerror", lambda e: errors.append(str(e)))
    rp.on("console", lambda m: m.text.startswith("[live]") and print("   ", m.text))
    rp.goto(base + "/")
    rp.fill("input[name=code]", code)
    rp.click("#pickup button")
    expect(rp).to_have_url(re.compile(r"/l/[A-Za-z0-9]+$"))
    try:
        expect(rp.locator("#live-status")).to_contain_text("全部接收完成", timeout=60_000)
    except Exception:
        page.screenshot(path=f"{args.shots}/x-live-sender.png", full_page=True)
        rp.screenshot(path=f"{args.shots}/x-live-recipient.png", full_page=True)
        print("sender panel:", page.inner_text("#live-panel"))
        raise
    expect(page.locator("#live-panel")).to_contain_text("已直接发送完成", timeout=30_000)
    d = download_row(rp, "video-backup.bin", "保存")
    assert read(d.path()) == read(big), "direct transfer corrupted the file"
    d = download_row(rp, "note.txt", "保存")
    assert read(d.path()) == read(note)
    rp.screenshot(path=f"{args.shots}/8-live-received.png", full_page=True)
    assert shares_count(page, base, pw) == before, "a direct transfer must not create a server share"
    ctx.close()
    print("live direct transfer ok (no server copy)")

    # ---- live transfer: forced failure -> encrypted server fallback --------
    start_send(page, base, [note, photo], live=True, query="?p2p=fail")
    expect(page.locator("#live-panel .code")).to_be_visible(timeout=30_000)
    code = page.inner_text("#live-panel .code").strip()
    ctx = browser.new_context(**ctx_kwargs("Pixel 7"))
    rp = ctx.new_page()
    rp.on("pageerror", lambda e: errors.append(str(e)))
    rp.on("console", lambda m: m.text.startswith("[live]") and print("   ", m.text))
    rp.goto(base + "/")
    rp.fill("input[name=code]", code)
    rp.click("#pickup button")
    expect(rp).to_have_url(re.compile(r"/p/[A-Za-z0-9]+.*#k="), timeout=120_000)
    wait_decrypted(rp)
    d = download_row(rp, "note.txt", "下载")
    assert read(d.path()) == read(note)
    rp.screenshot(path=f"{args.shots}/9-live-fallback.png", full_page=True)
    expect(page.locator("#result .result")).to_contain_text("直连没有成功", timeout=30_000)
    ctx.close()
    print("live fallback ok (encrypted server copy, same code)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1")
    ap.add_argument("--password", required=True)
    ap.add_argument("--shots", default="browser-shots")
    ap.add_argument("--browser", default="chromium", choices=["chromium", "webkit"])
    args = ap.parse_args()
    os.makedirs(args.shots, exist_ok=True)

    tmp = tempfile.mkdtemp()
    photo = os.path.join(tmp, "家庭照片.png")
    note = os.path.join(tmp, "note.txt")
    big = os.path.join(tmp, "video-backup.bin")
    png(photo)
    with open(note, "w", encoding="utf-8") as f:
        f.write("记得带伞\n")
    with open(big, "wb") as f:
        f.write(os.urandom(9 * 1024 * 1024 + 4321))

    with sync_playwright() as p:
        launch = {}
        if args.browser == "chromium":
            # Use real host addresses instead of mDNS names for WebRTC so two
            # browser contexts on the CI machine can connect directly.
            launch["args"] = ["--disable-features=WebRtcHideLocalIpsWithMdns"]
        browser = getattr(p, args.browser).launch(**launch)

        def ctx_kwargs(device):
            kw = dict(p.devices[device])
            kw["accept_downloads"] = True
            return kw
        sender_ctx = browser.new_context(**p.devices["iPhone 13"], accept_downloads=True)
        page = sender_ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        # Not JS bugs: expected HTTP errors (the deliberate wrong password),
        # and WebKit's CSP report for the user-agent stylesheets of native
        # form controls (<select>, <input type=file>), which render fine.
        def on_console(m):
            if m.type != "error":
                return
            if re.search(r"Failed to load resource: .*status of (401|404|410)", m.text):
                return
            if args.browser == "webkit" and m.text.startswith("Refused to apply a stylesheet"):
                print("  (webkit UA stylesheet CSP report at", m.location, ")")
                return
            errors.append(m.text)
        page.on("console", on_console)

        # ---- sender: log in --------------------------------------------
        page.goto(args.base + "/")
        expect(page.locator("#login")).to_be_visible()
        page.fill("#password", "not-the-password-123")
        page.click("#login button[type=submit]")
        expect(page.locator("#login-error")).to_contain_text("密码不正确")
        page.fill("#password", args.password)
        page.click("#login button[type=submit]")
        expect(page.locator("#composer")).to_be_visible()
        page.screenshot(path=f"{args.shots}/1-composer.png", full_page=True)

        # ---- sender: pick files and send ----------------------------------
        page.set_input_files("#files", [photo, note, big])
        expect(page.locator("#queue li")).to_have_count(3)
        # End-to-end encryption is on by default; this flow tests a plain
        # share (pickup code, server previews, zip).
        expect(page.locator("#e2e-mode")).to_be_checked()
        page.uncheck("#e2e-mode")
        expect(page.locator("#start")).to_be_enabled()
        page.select_option("#expiry", "86400")
        page.fill("#title", "周末照片")
        page.click("#start")
        expect(page.locator(".result .code")).to_be_visible(timeout=120_000)
        code = page.inner_text(".result .code").strip()
        link = page.get_attribute(".result .link a", "href")
        assert re.fullmatch(r"\d{6}", code), code
        assert "/p/" in link, link
        wait_js(page, "() => { const i = document.querySelector('.result img.qr');"
                      " return !!(i && i.complete && i.naturalWidth > 0); }")
        page.screenshot(path=f"{args.shots}/2-sent.png", full_page=True)
        print("sent: code", code, "link", link)

        # ---- recipient: pickup code on another phone ----------------------
        rec_ctx = browser.new_context(**p.devices["Pixel 7"], accept_downloads=True)
        rp = rec_ctx.new_page()
        rp.on("pageerror", lambda e: errors.append(str(e)))
        rp.on("response", lambda r: "/p/" in r.url and print(
            "  response", r.status, r.url.split("?")[0], r.headers.get("content-type"),
            r.headers.get("content-disposition")))
        rp.goto(args.base + "/")
        rp.fill("input[name=code]", code)
        rp.click("#pickup button")
        expect(rp).to_have_url(re.compile(r"/p/[A-Za-z0-9]+\?t="))
        expect(rp.locator("h1")).to_have_text("周末照片")
        expect(rp.locator(".grid li")).to_have_count(3)
        expect(rp.locator(".grid")).to_contain_text("家庭照片.png")
        wait_js(rp, "() => [...document.querySelectorAll('.grid img')]"
                    ".every(i => i.complete && i.naturalWidth > 0)")
        rp.screenshot(path=f"{args.shots}/3-pickup.png", full_page=True)

        with rp.expect_download() as dl:
            rp.click("text=全部下载")
        zpath = dl.value.path()
        z = zipfile.ZipFile(zpath)
        assert z.testzip() is None
        names = sorted(z.namelist())
        assert names == sorted(["家庭照片.png", "note.txt", "video-backup.bin"]), names
        assert z.read("video-backup.bin") == open(big, "rb").read()
        assert z.read("note.txt").decode("utf-8") == "记得带伞\n"
        print("zip ok:", names)

        # Single-file download keeps the UTF-8 name.
        try:
            with rp.expect_download(timeout=15_000) as dl2:
                rp.locator(".tile", has_text="note.txt").locator("a.dl").click()
        except Exception:
            rp.screenshot(path=f"{args.shots}/x-single-download-failed.png", full_page=True)
            print("  page url after click:", rp.url)
            raise
        assert dl2.value.suggested_filename == "note.txt", dl2.value.suggested_filename

        # ---- sender: manage the share on /me ------------------------------
        page.goto(args.base + "/me")
        item = page.locator(".share-list li", has_text="周末照片").first
        expect(item).to_be_visible()
        expect(item).to_contain_text(code)
        page.screenshot(path=f"{args.shots}/4-me.png", full_page=True)
        page.once("dialog", lambda d: d.accept())
        item.locator("text=撤回").click()
        expect(page.locator(".share-list li", has_text="周末照片").first).to_contain_text("已撤回")

        # Recipient reloads: the share is gone.
        rp.reload()
        expect(rp.locator("h1")).to_have_text("分享已撤回")
        rp.screenshot(path=f"{args.shots}/5-revoked.png", full_page=True)

        # Wrong code shows a friendly error.
        rp.goto(args.base + "/")
        rp.fill("input[name=code]", "000000" if code != "000000" else "111111")
        rp.click("#pickup button")
        expect(rp.locator("#pickup .error")).to_be_visible()

        encryption_and_live(p, browser, args, page, photo, note, big, ctx_kwargs, errors)
        browser.close()

    if errors:
        print("JavaScript errors:", errors)
        sys.exit(1)
    print("browser test passed")


if __name__ == "__main__":
    main()
