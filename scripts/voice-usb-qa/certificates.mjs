import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export function createQaCertificates(directory) {
  mkdirSync(directory, { mode: 0o700 }) // Never overwrite/reuse an existing key directory.
  const ca = join(directory, 'ca.pem'), key = join(directory, 'server-key.pem')
  const cert = join(directory, 'server.pem')
  const caKey = join(directory, 'ca-key.pem')
  const run = args => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const cn = `PDAO USB QA ${randomBytes(8).toString('hex')}`
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-keyout', caKey, '-out', ca, '-subj', `/CN=${cn}`,
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-addext', 'nameConstraints=critical,permitted;DNS:localhost'])
  run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', key,
    '-out', join(directory, 'server.csr'), '-subj', '/CN=localhost'])
  const extensions = join(directory, 'server.ext')
  writeFileSync(extensions, [
    'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth', 'subjectAltName=DNS:localhost',
  ].join('\n'), { mode: 0o600 })
  run(['x509', '-req', '-sha256', '-days', '2', '-in', join(directory, 'server.csr'),
    '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-out', cert, '-extfile', extensions])
  for (const file of [caKey, key, ca, cert]) chmodSync(file, 0o600)
  run(['verify', '-CAfile', ca, '-purpose', 'sslserver', '-verify_hostname', 'localhost', cert])
  return { ca, caKey, key, cert }
}

export const qaNetworkSecurityXml = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false">
    <trust-anchors><certificates src="system" /></trust-anchors>
  </base-config>
  <domain-config cleartextTrafficPermitted="false">
    <domain includeSubdomains="false">localhost</domain>
    <trust-anchors><certificates src="@raw/pdao_usb_qa_ca" /></trust-anchors>
  </domain-config>
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
  </domain-config>
</network-security-config>
`
