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
let sourceMarkers = 0
const lambdaCodeResources = Object.entries(template.Resources ?? {})
  .filter(([, resource]) => resource?.Type === 'AWS::Lambda::Function')
for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
  const code = resource?.Properties?.Code
  const marker = code?.ZipFile
  if (typeof marker !== 'string' || !marker.startsWith('__PDAO_SOURCE_FILE__:')) continue
  sourceMarkers += 1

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

if (injected !== sourceMarkers) throw new Error(`Not all Lambda source markers were rendered: ${injected}/${sourceMarkers}`)
if (lambdaCodeResources.length === 0 || lambdaCodeResources.some(([, resource]) => {
  const code = resource?.Properties?.Code
  const hasS3Key = typeof code?.S3Key === 'string' ||
    (code?.S3Key && typeof code.S3Key === 'object' && typeof code.S3Key.Ref === 'string')
  return !(typeof code?.ZipFile === 'string' || (typeof code?.S3Bucket === 'string' && hasS3Key))
})) throw new Error('Every Lambda code resource must use inline source or an explicit S3 artifact')

const rendered = `${JSON.stringify(template, null, 2)}\n`
if (outputArg) writeFileSync(resolve(outputArg), rendered, { mode: 0o600 })
else process.stdout.write(rendered)
