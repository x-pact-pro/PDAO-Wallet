#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleWalletBackend as bundleBackend } from './lib/bundle-wallet-backend.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const [templateArg, outputArg] = process.argv.slice(2)

if (!templateArg) {
  process.stderr.write('Usage: node scripts/render-cloudformation.mjs <template.json> [output.json]\n')
  process.exit(2)
}

const templatePath = resolve(root, templateArg)
const templateRelative = relative(root, templatePath)
if (templateRelative.startsWith('..') || isAbsolute(templateRelative)) {
  throw new Error('Template path must remain inside the repository')
}

const template = JSON.parse(readFileSync(templatePath, 'utf8'))
let injected = 0
for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
  const code = resource?.Properties?.Code
  const marker = code?.ZipFile
  if (typeof marker !== 'string' || !marker.startsWith('__PDAO_SOURCE_FILE__:')) continue

  const sourceRelative = marker.slice('__PDAO_SOURCE_FILE__:'.length)
  const sourcePath = resolve(root, sourceRelative)
  const sourceInsideRepo = relative(root, sourcePath)
  if (sourceInsideRepo.startsWith('..') || isAbsolute(sourceInsideRepo)) {
    throw new Error(`${logicalId}: source path escapes the repository`)
  }
  code.ZipFile = ['backend/wallet/handler.cjs', 'backend/ai/handler.cjs'].includes(sourceRelative)
    ? bundleBackend(sourcePath)
    : readFileSync(sourcePath, 'utf8').replace(/\r?\n$/, '')
  injected += 1
}

if (injected !== 1) throw new Error(`Expected one wallet Lambda source marker; found ${injected}`)

const rendered = `${JSON.stringify(template, null, 2)}\n`
if (outputArg) writeFileSync(resolve(outputArg), rendered, { mode: 0o600 })
else process.stdout.write(rendered)
