"""Replay local guest policy validation and accessibility in a compiled web archive."""

import argparse
import hashlib
import json
import os
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


class StaticFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


class StaticServer(ThreadingHTTPServer):
    request_queue_size = 64


def check(browser, origin, width, evidence):
    mobile = width == 390
    context = browser.new_context(viewport={"width": width, "height": 844 if mobile else 900},
                                  is_mobile=mobile, has_touch=mobile, service_workers="block")
    requests = []

    def intercept(route):
        request = route.request
        if request.method == "GET" and request.url.startswith(origin + "/"):
            route.continue_()
        else:
            requests.append((request.method, urlsplit(request.url).hostname))
            route.abort()

    context.route("**/*", intercept)
    context.route_web_socket("**/*", lambda socket: socket.close())
    page = context.new_page()
    page.set_default_timeout(30_000)

    def shot(name):
        if evidence:
            page.screenshot(path=str(evidence / f"{width}-{name}.png"), animations="disabled")

    def open_section(name):
        if mobile:
            page.get_by_role("button", name="Open navigation", exact=True).tap()
            page.get_by_role("dialog", name="Main navigation").get_by_role("button", name=name, exact=True).tap()
        else:
            page.locator("#wallet-navigation").get_by_role("button", name=name, exact=True).click()

    def associated_error(field, expected):
        expect(field).to_have_attribute("aria-invalid", "true")
        ids = field.get_attribute("aria-describedby").split()
        assert any(expected in (page.locator(f'[id="{item}"]').text_content() or "") for item in ids)

    key = "pdao-bot-policy-v2:guest"
    read_policy = lambda: page.evaluate("key => JSON.parse(localStorage.getItem(key))", key)
    try:
        page.goto(origin, wait_until="commit", timeout=90_000)
        page.get_by_role("button", name="Explore privately without sign-in").click(timeout=90_000)
        open_section("Bots")
        expect(page).to_have_url(origin + "/#bots")
        tabs = page.get_by_role("tablist", name="Bot workspace")
        policy = tabs.get_by_role("tab", name="Policy", exact=True)
        panel = page.get_by_role("tabpanel", name="Policy", exact=True)
        maximum = panel.get_by_label("Maximum order (USD)", exact=True)
        daily = panel.get_by_label("Daily strategy budget (USD)", exact=True)
        save = panel.get_by_role("button", name="Save policy")
        maximum.fill("42.5")
        daily.fill("150")
        save.click()
        expect(panel).to_contain_text("Saved policy · spending needs separate approval")
        prior = read_policy()
        assert (prior["maxOrder"], prior["dailyBudget"]) == ("42.5", "150")
        maximum.fill("not-a-number")
        daily.fill("-1")
        save.click()
        expect(maximum).to_be_focused()
        associated_error(maximum, "1,000,000")
        associated_error(daily, "1,000,000")
        expect(panel).to_contain_text("Using your unsaved draft.")
        assert read_policy() == prior
        shot("rejected")
        maximum.fill("0")
        daily.fill("")
        save.click()
        expect(panel).to_contain_text("Using your saved policy.")
        assert (read_policy()["maxOrder"], read_policy()["dailyBudget"]) == ("0", "")
        expect(panel.get_by_role("alert")).to_have_count(0)
        shot("saved")
        print(f"{width}px: invalid save preserved both limits; zero and blank saved.", flush=True)

        # Turn an otherwise valid saved record into an older invalid one and re-enter through the normal URL.
        damaged = {**read_policy(), "maxOrder": "old invalid", "dailyBudget": "-2"}
        page.evaluate("([key, value]) => localStorage.setItem(key, JSON.stringify(value))", [key, damaged])
        page.reload(wait_until="commit", timeout=90_000)
        expect(panel).to_contain_text("Using your unsaved draft.", timeout=90_000)
        expect(maximum).to_have_value("old invalid")
        associated_error(daily, "1,000,000")
        assert read_policy() == damaged
        maximum.fill("3")
        daily.fill("30")
        save.click()
        expect(panel).to_contain_text("Using your saved policy.")
        assert read_policy()["maxOrder"] == "3"
        print(f"{width}px: reopened and repaired the legacy draft.", flush=True)

        question = panel.get_by_label("Bot research question")
        question.fill("x" * 1100)
        associated_error(question, "Shorten your question")
        expect(panel.get_by_role("button", name="Send question")).to_be_disabled()
        question.fill("")
        expect(question).not_to_have_attribute("aria-invalid", "true")
        watch = panel.get_by_label("Tokens to watch")
        watch.fill(", ".join(f"TICKER{i}" for i in range(170)))
        associated_error(watch, "Shorten the watch list")
        expect(question).not_to_have_attribute("aria-invalid", "true")
        watch.fill("SOL, USDC")
        expect(tabs.locator('[tabindex="0"]')).to_have_count(1)
        for item in tabs.get_by_role("tab").all():
            controlled = page.locator("#" + item.get_attribute("aria-controls"))
            expect(controlled).to_have_attribute("aria-labelledby", item.get_attribute("id"))
        policy.focus()
        for keypress, name in [
            ("ArrowRight", "Vault"), ("End", "Trading desks"), ("ArrowRight", "Policy"),
            ("ArrowLeft", "Trading desks"), ("Home", "Policy"), ("ArrowRight", "Vault"),
        ]:
            page.keyboard.press(keypress)
            selected = tabs.get_by_role("tab", name=name, exact=True)
            expect(selected).to_be_focused()
            expect(selected).to_have_attribute("aria-selected", "true")
            expect(tabs.locator('[tabindex="0"]')).to_have_count(1)
            expect(page.get_by_role("tabpanel", name=name, exact=True)).to_be_visible()

        vault = page.get_by_role("tabpanel", name="Vault", exact=True)
        vault.get_by_label("Secret label", exact=True).fill("Disposable example")
        vault.get_by_label("Secret value", exact=True).fill("public-test-data")
        vault.get_by_label("Vault passphrase", exact=True).fill("test-only-ephemeral")
        vault.get_by_role("button", name="Encrypt & save").click()
        unlock = vault.get_by_label("Passphrase to reveal a stored value")
        unlock.fill("wrong-example")
        vault.get_by_role("button", name="Reveal secret").click()
        expect(vault.get_by_role("alert")).to_be_visible()
        associated_error(unlock, "passphrase did not unlock")
        unlock.fill("test-only-ephemeral")
        expect(unlock).not_to_have_attribute("aria-invalid", "true")
        vault.get_by_role("button", name="Reveal secret").click()
        expect(vault.locator("code")).to_have_text("public-test-data")
        vault.get_by_role("button", name="Delete secret").click()

        tabs.get_by_role("tab", name="Team Bots", exact=True).click()
        roster = page.get_by_role("tabpanel", name="Team Bots")
        remove = roster.get_by_role("button", name="Remove Market Scout")
        enable = roster.get_by_role("button", name="Enable Market Scout")
        target_sizes = {}
        for name, target in [("Remove Market Scout", remove), ("Enable Market Scout", enable)]:
            bounds = target.bounding_box()
            assert bounds and min(bounds["width"], bounds["height"]) >= 44, bounds
            target_sizes[name] = [bounds["width"], bounds["height"]]
        remove.click()
        expect(roster.get_by_role("button", name="Enable Risk Analyst")).to_be_focused()
        roster.get_by_role("button", name="Remove Risk Analyst").click()
        expect(roster.get_by_role("button", name="Add team bot")).to_be_focused()
        shot("roster-focus")
        open_section("PDAO Agent")
        balance = page.locator("details").filter(has=page.get_by_text("Look up a public balance", exact=True))
        balance.locator("summary").first.click()
        balance.get_by_label("Network").select_option("evm")
        address = balance.get_by_label("Public address")
        address.fill("invalid")
        count = len(requests)
        balance.get_by_role("button", name="Read public balance").click()
        associated_error(address, "valid public Ethereum address")
        assert not any(host and "publicnode" in host for _, host in requests[count:])
        shot("address-error")
        address.fill("0x" + "0" * 40)
        expect(address).not_to_have_attribute("aria-invalid", "true")
        balance.get_by_role("button", name="Read public balance").click()
        expect(balance.get_by_role("alert")).to_be_visible()
        expect(address).not_to_have_attribute("aria-invalid", "true")
        return {"width": width, "validSavedLimits": ["0", ""], "repairedLegacyLimit": "3", "rosterTouchTargetsCssPx": target_sizes,
                "keyboardTabCases": 6, "rosterFocus": ["Enable Risk Analyst", "Add team bot"],
                "fieldErrors": ["maximum order", "daily budget", "question", "watch list", "passphrase", "address"],
                "outboundRequestsForwarded": 0}
    finally:
        context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path)
    parser.add_argument("--evidence", type=Path)
    opts = parser.parse_args()
    entry = re.search(r'<script[^>]+src="(/assets/[^"]+)"', (opts.dist / "index.html").read_text())
    assert entry, "A compiled normal wallet entry is required"
    if opts.evidence:
        opts.evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
    expect.set_options(timeout=30_000)
    with StaticServer(("127.0.0.1", 0), partial(StaticFiles, directory=opts.dist)) as server, sync_playwright() as pw:
        Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=os.environ.get("CHROME_BIN", "/usr/bin/google-chrome"),
                                     args=["--disable-background-networking", "--no-proxy-server",
                                           "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
        try:
            results = [check(browser, f"http://127.0.0.1:{server.server_port}", w, opts.evidence) for w in [1440, 390]]
        finally:
            browser.close()
            server.shutdown()
    report = {"entry": entry[1], "sha256": hashlib.sha256((opts.dist / entry[1][1:]).read_bytes()).hexdigest(),
              "contexts": results}
    if opts.evidence:
        (opts.evidence / "result.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))
