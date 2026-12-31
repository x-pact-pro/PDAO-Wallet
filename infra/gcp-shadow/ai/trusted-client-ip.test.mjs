import test from 'node:test'
import assert from 'node:assert/strict'
import { trustedGatewayClientIp } from './trusted-client-ip.mjs'

test('prefers the client IP injected by the trusted production load balancer', () => {
  assert.equal(trustedGatewayClientIp(
    '203.0.113.77,196.128.231.79,136.124.33.177',
    'for="203.0.113.77";proto=https,for="196.128.231.79";proto=https',
    '198.51.100.42',
  ), '198.51.100.42')
  assert.equal(trustedGatewayClientIp(undefined, undefined, '203.0.113.7:443'), '')
  assert.equal(trustedGatewayClientIp(undefined, undefined, 'not-an-ip'), '')
})

test('uses the caller appended immediately before the Google frontend hop', () => {
  assert.equal(trustedGatewayClientIp('196.128.231.79,136.124.33.177'), '196.128.231.79')
  assert.equal(trustedGatewayClientIp('203.0.113.77,196.128.231.79,136.124.33.177'), '196.128.231.79')
  assert.equal(trustedGatewayClientIp('198.51.100.9, 203.0.113.77, 2001:db8::7, 2001:db8::8'), '2001:db8::7')
})

test('uses the RFC Forwarded chain when X-Forwarded-For is absent or incomplete', () => {
  assert.equal(trustedGatewayClientIp(undefined,
    'for="196.128.237.115";proto=https,for="34.96.44.130";proto=https'), '196.128.237.115')
  assert.equal(trustedGatewayClientIp('203.0.113.7',
    'for="2001:db8::7";proto=https,for="2001:db8::8";proto=https'), '2001:db8::7')
})

test('rejects incomplete, malformed, or excessive proxy chains', () => {
  assert.equal(trustedGatewayClientIp('203.0.113.7'), '')
  assert.equal(trustedGatewayClientIp('spoof,203.0.113.7'), '')
  assert.equal(trustedGatewayClientIp('203.0.113.7,spoof'), '')
  assert.equal(trustedGatewayClientIp(Array(11).fill('203.0.113.7').join(',')), '')
  assert.equal(trustedGatewayClientIp(undefined), '')
  assert.equal(trustedGatewayClientIp(undefined, 'for=unknown,for="34.96.44.130"'), '')
  assert.equal(trustedGatewayClientIp(undefined, 'for="203.0.113.7:443",for="34.96.44.130"'), '')
})
