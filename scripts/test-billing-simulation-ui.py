"""Run against a fresh opted-in local simulator. Requires Python Playwright and Chromium."""
import os
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright

ORIGIN = 'http://127.0.0.1:5174'


def smoke(page, context):
    # Only the actual local wallet, Vite assets and its simulation ledger may respond.
    context.route('**/*', lambda r: r.continue_() if urlsplit(r.request.url).netloc == '127.0.0.1:5174' else r.abort())
    calls = []
    def record(req):
        if '/__billing-simulation/' in req.url:
            calls.append((urlsplit(req.url).path.rsplit('/', 1)[-1], req.post_data_json))
    page.on('request', record)
    page.goto(ORIGIN, wait_until='domcontentloaded')
    page.get_by_role('button', name='Explore privately without sign-in').click()
    nav = page.locator('#wallet-navigation')
    nav.get_by_role('button', name='PDAO Agent', exact=True).click()
    plans = page.locator('.assistant-plans')
    plans.locator('summary').click()
    expect(plans.get_by_text('Local billing SIMULATION', exact=True)).to_be_visible()
    assert not calls
    plans.get_by_label('Test account', exact=True).select_option('A')
    expect(plans.get_by_text('No test allowances.')).to_be_visible()
    offers = plans.get_by_label('Test offer')
    offers.select_option('sim.bundle')
    expect(plans.get_by_text('1 USDC', exact=True)).to_be_visible()
    expect(plans.get_by_text('10 Bots units for the period', exact=False)).to_be_visible()
    assert not any(action == 'checkout' for action, _ in calls)

    def lose_ack(route):
        assert route.fetch().ok  # server commits, browser loses the acknowledgement
        route.abort()
    page.route(f'{ORIGIN}/__billing-simulation/checkout', lose_ack, times=1)
    plans.get_by_role('button', name='Confirm test checkout').click()
    expect(plans.get_by_role('button', name='Retry saved test action')).to_be_enabled()
    page.reload(wait_until='domcontentloaded')
    plans.locator('summary').click()
    bundle = plans.get_by_role('article', name='Bundled prepaid allowance')
    expect(bundle).to_have_count(1)
    plans.get_by_role('button', name='Retry saved test action').click()
    expect(plans.get_by_text('Test checkout reconciled.')).to_be_visible()
    checkout_ids = [b['requestId'] for a, b in calls if a == 'checkout']
    assert len(checkout_ids) == 2 and checkout_ids[0] == checkout_ids[1]
    expect(bundle).to_have_count(1)
    print('PASS · Ask checkout recovers the original order after reload', flush=True)
    page.route(f'{ORIGIN}/__billing-simulation/consume', lose_ack, times=1)
    bundle.get_by_role('button', name='Use one test Bots unit').click()
    expect(plans.get_by_role('button', name='Retry saved test action')).to_be_enabled()
    plans.get_by_label('Test account', exact=True).select_option('B')
    expect(plans.get_by_text('No test allowances.')).to_be_visible()
    expect(plans.get_by_role('button', name='Retry saved test action')).to_have_count(0)
    plans.get_by_label('Test account', exact=True).select_option('A')
    plans.get_by_role('button', name='Retry saved test action').click()
    expect(bundle.get_by_text('Bots units remaining 9', exact=False)).to_be_visible()
    expect(plans.get_by_text('Test unit recorded.')).to_be_visible()
    usage_ids = [b['usageId'] for a, b in calls if a == 'consume']
    assert len(usage_ids) == 2 and usage_ids[0] == usage_ids[1]
    print('PASS · switched accounts isolate pending usage and reconcile once', flush=True)

    nav.get_by_role('button', name='Bots', exact=True).click()
    plans.locator('summary').click()
    expect(bundle.get_by_text('Bots units remaining 9', exact=False)).to_be_visible()
    for value, label, cost, remaining in [('sim.individual', 'Individual prepaid', '0.5 USDC', 4),
                                          ('sim.use', 'Pay per use', '0.01 USDC', 0),
                                          ('sim.trial', 'Free trial quota', '0 USDC', 1)]:
        offers.select_option(value)
        expect(plans.get_by_text(cost, exact=True)).to_be_visible()
        confirm = plans.get_by_role('button', name='Activate test trial' if value == 'sim.trial' else 'Confirm test checkout')
        confirm.click()
        grant = plans.get_by_role('article', name=f'{label} allowance')
        grant.get_by_role('button', name='Use one test Ask unit').click()
        expect(grant.get_by_text(f'Ask units remaining {remaining}', exact=False)).to_be_visible()
        print(f'PASS · Bots {label} preview, checkout and use', flush=True)
        if value == 'sim.trial':
            offers.select_option(value)
            expect(confirm).to_be_disabled()
        if value == 'sim.use':
            expect(grant.get_by_role('button')).to_be_disabled()
    expect(plans.get_by_role('article')).to_have_count(4)
    plans.get_by_label('Test account', exact=True).select_option('B')
    expect(plans.get_by_text('No test allowances.')).to_be_visible()
    page.reload(wait_until='domcontentloaded')
    plans.locator('summary').click()
    expect(plans.get_by_text('No test allowances.')).to_be_visible()
    plans.get_by_label('Test account', exact=True).select_option('A')
    expect(plans.get_by_role('article')).to_have_count(4)
    assert page.evaluate("""() => Object.entries(sessionStorage).filter(([key]) =>
        key.startsWith('pdao.billing-simulation.')).every(([key, value]) =>
        key === 'pdao.billing-simulation.account' && value === 'A')""")
    if os.environ.get('PDAO_BILLING_WAIT_EXPIRY') == '1':
        trial = plans.get_by_role('article', name='Free trial quota allowance')
        expect(trial.get_by_text('Ask units remaining 2', exact=False)).to_be_visible(timeout=90000)
        expect(trial.get_by_text('Free trial quota · Expired')).to_be_visible(timeout=190000)
        expect(trial.get_by_role('button')).to_be_disabled()
        print('PASS · actual test trial reset and expiry rendered from the timed ledger read', flush=True)
    print('PASS · normal Ask and Bots, four previews/checkouts, account isolation, reload and same-ID retry for lost checkout and usage')


if __name__ == '__main__':
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'), args=['--disable-background-networking', '--no-proxy-server', '--disable-component-update'])
        context = browser.new_context(viewport={'width': 1280, 'height': 800}, service_workers='block')
        page = context.new_page()
        page.set_default_timeout(60000)
        expect.set_options(timeout=35000)
        smoke(page, context)
        browser.close()
