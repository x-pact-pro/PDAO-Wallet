import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  GOOGLE_TAG_MANAGER_CONTAINER_ID,
  transformWebTagManagerHtml,
  webTagManagerPlugin,
} from './web-tag-manager.mjs'

const source = await readFile(new URL('../index.html', import.meta.url), 'utf8')

test('injects the official GTM container into the web head and body only', () => {
  const web = transformWebTagManagerHtml(source, true)
  const head = web.slice(0, web.indexOf('</head>'))
  const body = web.slice(web.indexOf('<body>'))

  assert.match(head, /www\.googletagmanager\.com\/gtm\.js\?id=/)
  assert.match(head, new RegExp(GOOGLE_TAG_MANAGER_CONTAINER_ID))
  assert.match(body, /www\.googletagmanager\.com\/ns\.html\?id=GTM-P4TPG9R3/)
  assert.equal((web.match(/GTM-P4TPG9R3/g) ?? []).length, 2)
  assert.doesNotMatch(web, /PDAO_WEB_GTM_(?:HEAD|BODY)/)
})

test('removes GTM markers from extension, Android, and other non-web builds', () => {
  const packagedClient = transformWebTagManagerHtml(source, false)
  assert.doesNotMatch(packagedClient, /GTM-P4TPG9R3|googletagmanager|PDAO_WEB_GTM_/)
})

test('leaves marker-free non-web HTML fixtures unchanged', () => {
  const fixture = '<!doctype html><title>Wallet fixture</title>'
  assert.equal(transformWebTagManagerHtml(fixture, false), fixture)
})

test('the build plugin is opt-in to the explicit web surface', () => {
  assert.equal(webTagManagerPlugin(false).transformIndexHtml(source).includes(GOOGLE_TAG_MANAGER_CONTAINER_ID), false)
  assert.equal(webTagManagerPlugin(true).transformIndexHtml(source).includes(GOOGLE_TAG_MANAGER_CONTAINER_ID), true)
})
