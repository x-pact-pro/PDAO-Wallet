import test from 'node:test'
import assert from 'node:assert/strict'
import { trustedGatewayClientIp } from './trusted-client-ip.mjs'

test('uses the caller appended immediately before the Google frontend hop', () => {
  assert.equal(trustedGatewayClientIp('196.128.231.79,136.124.33.177'), '196.128.231.79')
  assert.equal(trustedGatewayClientIp('203.0.113.77,196.128.231.79,136.124.33.177'), '196.128.231.79')
  assert.equal(trustedGatewayClientIp('198.51.100.9, 203.0.113.77, 2001:db8::7, 2001:db8::8'), '2001:db8::7')
})

test('rejects incomplete, malformed, or excessive proxy chains', () => {
  assert.equal(trustedGatewayClientIp('203.0.113.7'), '')
  assert.equal(trustedGatewayClientIp('spoof,203.0.113.7'), '')
  assert.equal(trustedGatewayClientIp('203.0.113.7,spoof'), '')
  assert.equal(trustedGatewayClientIp(Array(11).fill('203.0.113.7').join(',')), '')
  assert.equal(trustedGatewayClientIp(undefined), '')
})
