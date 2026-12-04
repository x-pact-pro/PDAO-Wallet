"""Exercise Portfolio against a supplied web build using synthetic public holdings."""
import json
import mimetypes
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


dist = Path(sys.argv[1]).resolve()
origin = "http://127.0.0.1:5187"
owner = "0x" + "12" * 20
pages = []
writes = []
forbidden_provider_requests = []


def intercept(route):
    req = route.request
    url = urlsplit(req.url)
    if url.netloc == "127.0.0.1:5187" and req.method == "GET":
        path = (dist / (url.path.lstrip("/") or "index.html")).resolve()
        if path.is_relative_to(dist) and path.is_file():
            return route.fulfill(path=path, content_type=mimetypes.guess_type(path.name)[0] or "application/octet-stream")
    headers = {"Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "content-type",
               "Access-Control-Allow-Methods": "GET, POST, OPTIONS"}
    if req.method == "OPTIONS":
        return route.fulfill(status=204, headers=headers)
    if url.netloc == "eth.blockscout.com" and req.method == "GET":
        if url.path == "/api/v2/blocks":
            return route.fulfill(json={"items": [{"height": 1234, "timestamp": datetime.now(timezone.utc).isoformat()}]}, headers=headers)
        assert url.path == f"/api/v2/addresses/{owner}/tokens"
        query = parse_qs(url.query)
        assert query["type"] == ["ERC-20"]
        page = int(query.get("id", [0])[0])
        pages.append(page)
        items = []
        for i in range(50 if page < 4 else 1):
            n = 50 * page + i
            items.append({"value": "23500007", "token": {"type": "ERC-20", "decimals": None if n == 200 else "6",
                          "name": f"Fixture token {n}", "address_hash": f"0x{n + 1:040x}"}})
        return route.fulfill(json={"items": items, "next_page_params": {"id": page + 1, "value": "23500007"} if page < 4 else None}, headers=headers)
    if req.method == "POST":
        data = req.post_data_json
        if url.hostname in ("eth-mainnet.g.alchemy.com", "cloudflare-eth.com", "ethereum-rpc.publicnode.com"):
            if data["method"] == "eth_chainId":
                result = "0x1"
            elif data["method"] == "eth_getBalance" and data["params"] == [owner, "latest"]:
                result = "0x0"
            elif data["method"] == "eth_call" and data["params"][0]["data"] == "0x70a08231" + owner[2:].zfill(64):
                result = "0x" + "0" * 64
            else:
                writes.append(data["method"])
                return route.abort()
            return route.fulfill(json={"jsonrpc": "2.0", "id": data["id"], "result": result}, headers=headers)
        writes.append(url.path)
    if req.method == 'GET' and url.hostname in ('api.geckoterminal.com', 'api.dexscreener.com', 'opensea.io'):
        forbidden_provider_requests.append(req.url)
        return route.abort()
    return route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("PDAO_CHROMIUM"),
                                 args=["--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"])
    try:
        context = browser.new_context(service_workers="block")
        context.route("**/*", intercept)
        page = context.new_page()
        expect.set_options(timeout=30000)
        page.goto(origin, wait_until="domcontentloaded", timeout=90000)
        # Public display fields only. This fixture has no vault ciphertext or signer.
        page.evaluate("""owner => new Promise((resolve, reject) => {
          const req = indexedDB.open('pdao-wallet-vault-v1', 2);
          req.onupgradeneeded = () => {
            for (const store of ['wallets','bot-vault']) req.result.createObjectStore(store, {keyPath:'id'});
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result, tx = db.transaction('wallets', 'readwrite');
            tx.objectStore('wallets').put({id:'fixture',createdAt:1,evmAddress:owner,solanaAddress:''});
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
          };
        })""", owner)
        page.get_by_role("button", name="Explore privately without sign-in").click()
        ledger = page.get_by_role("region", name="Balances by network")
        more = ledger.get_by_role("button", name="Load more Ethereum tokens")
        expect(more).to_be_enabled()
        expect(ledger.locator("details.portfolio-token")).to_have_count(200)
        assert pages == [0, 1, 2, 3]
        priced = ledger.get_by_role('region', name='Priced wallet tokens', exact=True)
        unpriced = ledger.get_by_role('region', name='Unpriced wallet tokens', exact=True)
        expect(priced).to_have_count(0)
        expect(unpriced.locator('details')).to_have_count(200)
        row = unpriced.locator('details').filter(has=page.get_by_text('Fixture token 0', exact=True))
        row.locator('summary').click()
        expect(row).to_contain_text('Price unavailable')
        expect(row).to_contain_text('Blockscout')
        row.locator('summary').click()
        more.click()
        expect(ledger.locator("details.portfolio-token")).to_have_count(201)
        expect(more).to_have_count(0)
        last = ledger.locator("details.portfolio-token").filter(has_text="Fixture token 200")
        last.locator("summary").click()
        expect(last).to_contain_text("23500007 raw units")
        expect(last).to_contain_text("Decimals unavailable")
        expect(last).to_contain_text(f"0x{201:040x}")
        expect(last).to_contain_text(owner)
        expect(ledger.get_by_text("Ethereum token indexing was incomplete", exact=False)).to_have_count(0)
        expect(page.get_by_role("status").filter(has_text="No fresh USD valuation is available.")).to_be_visible()
        assert not forbidden_provider_requests, forbidden_provider_requests
        assert pages == [0, 1, 2, 3, 4] and not writes, json.dumps({"pages": pages, "unexpected": writes})
        print("PASS Portfolio preserved exact balances and metadata, withheld unavailable valuations, loaded 200 then 201 ERC-20 rows, and made no DEX/NFT marketplace calls.")
    finally:
        browser.close()
