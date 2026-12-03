#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleWalletBackend } from './lib/bundle-wallet-backend.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const output = process.argv[2]
if (!output) {
  process.stderr.write('Usage: node scripts/package-wallet-backend.mjs <output.zip>\n')
  process.exit(2)
}

const outputPath = resolve(output)
const work = mkdtempSync(resolve(tmpdir(), 'pdao-wallet-backend-'))
const indexPath = resolve(work, 'index.js')
const archivePath = resolve(work, 'wallet-api.zip')

try {
  chmodSync(work, 0o700)
  writeFileSync(indexPath, bundleWalletBackend(resolve(root, 'backend/wallet/handler.cjs')), { mode: 0o600 })
  const reproducibleTime = new Date('2026-01-01T00:00:00.000Z')
  utimesSync(indexPath, reproducibleTime, reproducibleTime)
  execFileSync('zip', ['-X', '-q', '-j', archivePath, indexPath], {
    env: { ...process.env, TZ: 'UTC' },
  })
  const bytes = readFileSync(archivePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dirname(outputPath), { recursive: true }))
  writeFileSync(outputPath, bytes, { mode: 0o600 })
  process.stdout.write(`${JSON.stringify({
    output: outputPath,
    size: bytes.length,
    sha256,
    s3Key: `codex-evm-lifi-20261126/wallet-api-bundle-${sha256}.zip`,
  })}\n`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
