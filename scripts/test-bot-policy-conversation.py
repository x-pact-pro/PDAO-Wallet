"""Offline Chromium journey. Pass a Vite build containing index.html and scripts/fixtures/spr-wallet-entry.html."""
import mimetypes
import os
import sys
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

dist = Path(sys.argv[1]).resolve()
questions = []
pending = []
blocked_writes = []
tickets = []

@contextmanager
def serve_build():
    # Chromium's AudioWorklet loader also needs a reachable same-origin asset.
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory=str(dist))) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            worker.join()


def respond(route, answer):
    route.fulfill(json={'answer': answer}, headers={'Access-Control-Allow-Origin': origin})


def intercept(route):
    req = route.request
    url = urlsplit(req.url)
    if req.method == 'GET' and req.url.startswith(origin + '/'):
        file = (dist / (url.path.lstrip('/') or 'index.html')).resolve()
        if file.is_relative_to(dist) and file.is_file():
            if url.path == '/pdao-config.js':
                return route.fulfill(content_type='application/javascript', body=file.read_text()
                    + "\nwindow.PDAO_CONFIG = {...window.PDAO_CONFIG, voice:{origin:'https://voice.privatedao.org'}};")
            return route.fulfill(path=file, content_type=mimetypes.guess_type(file.name)[0] or 'application/octet-stream')
    if url.hostname == 'voice.privatedao.org' and url.path == '/v1/voice/tickets':
        headers = {'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization',
                   'Access-Control-Allow-Methods': 'POST'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        assert req.method == 'POST' and req.headers['authorization'] == 'Bearer offline-fixture-token'
        tickets.append(True)
        return route.fulfill(json={'ticket': 'offline_fixture_voice_ticket'}, headers=headers)
    if url.hostname == 'rhp4rjefsk.execute-api.us-east-1.amazonaws.com' and url.path == '/v1/ai/ask':
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers={'Access-Control-Allow-Origin': origin,
                'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'POST'})
        assert req.method == 'POST'
        body = req.post_data_json
        assert body['context'] == 'bot_policy_review' and body['interaction'] == 'conversation'
        assert len(body['message'].encode('utf-16-le')) <= 2400
        questions.append(body)
        if body['message'].endswith('Hold this reply'):
            pending.append(route)
            return
        if body['message'].endswith('Try this again') and sum(q['message'] == body['message'] for q in questions) == 1:
            return route.fulfill(status=503, json={'error': 'Fixture service unavailable'},
                                 headers={'Access-Control-Allow-Origin': origin})
        return respond(route, f'Fixture analysis {len(questions)}')
    if req.method == 'POST' and any(fragment in url.path for fragment in ('/spr/', '/jobs', '/privatepay/', '/execute')):
        blocked_writes.append(url.path)
    route.abort()


with serve_build() as origin, sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.environ.get('PDAO_CHROMIUM'),
        args=['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
              '--use-fake-device-for-media-stream'])
    context = browser.new_context(service_workers='block')
    context.grant_permissions(['microphone'], origin=origin)
    context.route('**/*', intercept)
    # Only the gateway transport is a fixture. Chromium handles the microphone, worklet and AudioContext.
    context.add_init_script("""window.voiceFrames = []; window.closedSockets = 0;
      window.WebSocket = class {
        static OPEN = 1;
        constructor(url, protocols) {
          if (String(url) !== 'wss://voice.privatedao.org/v1/voice' ||
              protocols[0] !== 'pdao.voice.v1' || protocols[1] !== 'pdao.ticket.offline_fixture_voice_ticket')
            throw Error('Unexpected fixture socket');
          this.protocol = 'pdao.voice.v1'; this.bufferedAmount = 0; this.readyState = 0;
          setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
        }
        send(data) {
          if (typeof data !== 'string') return;
          const frame = JSON.parse(data); window.voiceFrames.push(frame);
          if (frame.type === 'start') setTimeout(() => this.onmessage?.({data:'{"type":"ready"}'}), 0);
        }
        close() { this.readyState = 3; window.closedSockets++; }
      };""")
    page = context.new_page()
    expect.set_options(timeout=20000)
    page.goto(origin, wait_until='domcontentloaded', timeout=60000)
    page.get_by_role('button', name='Explore privately without sign-in').click()
    page.locator('#wallet-navigation').get_by_role('button', name='Bots', exact=True).click()
    expect(page).to_have_url(origin + '/#bots')
    assistant = page.get_by_role('region', name='Trading assistant', exact=True)
    expect(assistant.get_by_text('Using your unsaved draft.', exact=False)).to_be_visible()
    assert page.locator('.bot-policy-main > section').first.get_attribute('aria-labelledby') == 'bot-assistant-title'
    expect(page.get_by_role('region', name='Delegated trading')).to_contain_text('Trading execution: local configuration only')
    expect(page.get_by_role('button', name='Review policy')).to_be_enabled()
    assert not questions

    ask = assistant.get_by_label('Bot research question')
    send = assistant.get_by_role('button', name='Send question')
    chat = assistant.get_by_role('log', name='Trading conversation')
    page.get_by_label('Bot name', exact=True).fill('DO_NOT_SEND_NAME')
    page.get_by_label('Strategy', exact=True).select_option('DCA')
    page.get_by_label('Tokens to watch').fill('SOL, USDC, not/a/symbol')
    page.get_by_label('Maximum order (USD)').fill('0')
    page.get_by_label('Daily strategy budget (USD)').fill('')
    page.get_by_label('Slippage (basis points)').fill('35')
    page.get_by_label('Stop-loss (%)').fill('3')
    page.get_by_label('Take-profit (%)').fill('18')
    page.get_by_role('radio', name='Private only').check()
    ask.fill('What fits these limits?')
    send.click()
    expect(chat).to_contain_text('Fixture analysis 1')
    msg = questions[0]['message']
    assert msg.endswith('\nUser question: What fits these limits?') and not questions[0]['history']
    assert 'responseLanguage' not in questions[0]
    for field in ('Unsaved draft', 'Network: Solana Mainnet', 'Strategy: DCA', 'Watch symbols: SOL, USDC',
                  'Maximum order USD: 0', 'Daily budget USD: not configured', 'Slippage bps: 35',
                  'Stop-loss %: 3', 'Take-profit %: 18', 'Execution privacy: Private only'):
        assert field in msg, field
    assert 'DO_NOT_SEND_NAME' not in msg and 'not/a/symbol' not in msg
    followup = 'ما الذي يجب أن أتحقّق منه أولًا؟'
    ask.fill(followup)
    send.click()
    expect(chat).to_contain_text('Fixture analysis 2')
    assert questions[-1]['message'].endswith('\nUser question: ' + followup)
    assert 'responseLanguage' not in questions[-1]
    assert questions[-1]['history'] == [{'role': 'user', 'content': 'What fits these limits?'},
                                         {'role': 'assistant', 'content': 'Fixture analysis 1'}]
    page.get_by_role('button', name='Save policy').click()
    expect(assistant).to_contain_text('Using your saved policy.')
    expect(chat).to_have_count(0)
    page.get_by_role('button', name='Review policy').click()
    expect(chat).to_contain_text('Fixture analysis 3')
    assert questions[-1]['message'].startswith('Saved policy') and not questions[-1]['history']
    assert questions[-1]['message'].endswith('Answer in English.')
    assert questions[-1]['responseLanguage'] == 'en-US'
    page.get_by_label('Maximum order (USD)').fill('11')
    expect(chat).to_have_count(0)
    ask.fill('🚦' * 600)
    expect(ask).to_have_value('🚦' * 600)
    expect(assistant.get_by_role('alert')).to_contain_text('Shorten your question')
    expect(send).to_be_disabled()
    ask.fill('Compare my cap.')
    send.click()
    expect(chat).to_contain_text('Fixture analysis 4')
    assert 'Maximum order USD: 11' in questions[-1]['message']
    assert 'Previously saved values for changed fields: Maximum order USD: 0' in questions[-1]['message']
    assert not questions[-1]['history']

    ask.fill('Hold this reply')
    send.click()
    expect(assistant.get_by_role('button', name='Reviewing…')).to_be_visible()
    page.get_by_label('Network', exact=True).select_option('Base')
    expect(ask).to_have_value('')
    expect(chat).to_have_count(0)
    respond(pending.pop(), 'Retired network reply')
    expect(assistant).not_to_contain_text('Retired network reply')
    ask.fill('What changes on Base?')
    send.click()
    expect(chat).to_contain_text('Fixture analysis 6')
    assert 'Execution privacy: not applicable' in questions[-1]['message'] and not questions[-1]['history']

    page.goto(origin + '/scripts/fixtures/spr-wallet-entry.html#bots', wait_until='domcontentloaded', timeout=60000)
    expect(assistant).to_be_visible()
    expect(chat).to_have_count(0)
    expect(page.get_by_label('Network', exact=True)).to_have_value('Solana Mainnet')
    page.get_by_label('Maximum order (USD)').fill('77')
    ask.fill('Account-specific question')
    send.click()
    expect(chat).to_contain_text('Fixture analysis 7')
    ask.fill('Unsent owner draft')
    page.evaluate("document.dispatchEvent(new Event('fixture-owner-switch'))")
    expect(ask).to_have_value('')
    expect(chat).to_have_count(0)
    expect(page.get_by_label('Maximum order (USD)')).to_have_value('25')
    ask.fill('Hold this reply')
    send.click()
    expect(assistant.get_by_text('Waiting for the trading assistant…', exact=True)).to_be_visible()
    assistant.get_by_role('button', name='Cancel request').click()
    expect(ask).to_have_value('Hold this reply')
    respond(pending.pop(), 'Cancelled reply')
    expect(chat).to_have_count(0)
    ask.fill('Try this again')
    send.click()
    expect(assistant.get_by_role('alert')).to_have_text('Fixture service unavailable')
    expect(ask).to_have_value('Try this again')
    expect(chat).to_have_count(0)
    count = len(questions)
    assistant.get_by_role('button', name='Retry question').click()
    expect(chat).to_contain_text(f'Fixture analysis {count + 1}')
    assert len(questions) == count + 1 and questions[-1] == questions[-2]
    page.get_by_role('button', name='Save policy').click()
    page.get_by_label('Maximum order (USD)').fill('13')
    page.evaluate("""() => {
        const key = 'pdao-bot-policy-v2:' + encodeURIComponent('auth0|fixture-two')
        const policy = JSON.parse(localStorage.getItem(key))
        localStorage.setItem(key, JSON.stringify({...policy, maxOrder: '60', stopLoss: '6'}))
        window.dispatchEvent(new StorageEvent('storage', {key, storageArea: localStorage}))
    }""")
    expect(page.get_by_label('Maximum order (USD)')).to_have_value('13')
    expect(page.get_by_label('Stop-loss (%)')).to_have_value('6')
    expect(chat).to_have_count(0)
    ask.fill('Which cap is saved?')
    send.click()
    expect(chat).to_contain_text(f'Fixture analysis {count + 2}')
    assert 'Maximum order USD: 13' in questions[-1]['message']
    assert 'Previously saved values for changed fields: Maximum order USD: 60' in questions[-1]['message']
    assert not blocked_writes
    assert not tickets and not page.evaluate('window.voiceFrames.length')
    page.get_by_label('Tokens to watch').fill('SOL, BTC, not/a/symbol')
    page.get_by_label('Strategy', exact=True).select_option('DCA')
    talk = assistant.get_by_role('button', name='Talk', exact=True)
    voice = assistant.get_by_role('region', name='Direct voice conversation')
    talk.click()
    expect(voice).to_have_attribute('data-voice-state', 'listening')
    first = page.evaluate('window.voiceFrames[0]')
    assert first['role'] == 'bot' and first['language'] == 'en-US'
    assert first['policy'] == {'maxOrderUsd': 13, 'dailyBudgetUsd': 100, 'privacyMode': 'public_only',
        'planning': {'status': 'draft', 'network': 'Solana Mainnet', 'strategy': 'DCA', 'watchSymbols': ['SOL', 'BTC'],
                     'slippageBps': 50, 'stopLossPct': 6, 'takeProfitPct': 15}}
    ask.fill('A separate unsent text question')
    expect(voice).to_have_attribute('data-voice-state', 'listening')
    assert len(tickets) == 1 and page.evaluate('window.closedSockets') == 0
    page.get_by_label('Take-profit (%)').fill('20')
    expect(voice).to_have_attribute('data-voice-state', 'idle')
    assert len(tickets) == 1 and page.evaluate('window.closedSockets') == 1
    assert page.evaluate("window.voiceFrames.at(-1).type") == 'stop'
    page.get_by_role('button', name='Save policy').click()
    talk.click()
    expect(voice).to_have_attribute('data-voice-state', 'listening')
    latest = page.evaluate("window.voiceFrames.filter(f => f.type === 'start').at(-1).policy.planning")
    assert latest['status'] == 'saved' and latest['takeProfitPct'] == 20 and len(tickets) == 2
    voice.get_by_role('button', name='Stop conversation', exact=True).click()
    expect(voice).to_have_attribute('data-voice-state', 'idle')
    browser.close()
    print('PASS: normal Bots text, cancel/retry, cross-tab/owner isolation and explicit English Talk with scoped fixture frames')
