import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const baseVersion = packageJson.version

function versionParts(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error('The canonical package version must use major.minor.patch.')
  }
  const parts = value.split('.').map(Number)
  if (parts.some(part => !Number.isSafeInteger(part) || part < 0 || part > 65_535)) {
    throw new Error('Version components must be between 0 and 65535.')
  }
  return parts
}

export function resolveReleaseVersion(runNumber) {
  const [major, baseMinor, basePatch] = versionParts(baseVersion)
  if (runNumber === undefined || runNumber === null || runNumber === '') {
    const androidVersionCode = major * 100_000_000 + baseMinor * 65_536 + basePatch
    if (!Number.isSafeInteger(androidVersionCode) || androidVersionCode > 2_100_000_000) {
      throw new Error('The package version cannot be encoded as an Android versionCode.')
    }
    return { version: baseVersion, androidVersionCode }
  }
  const sequence = Number(runNumber)
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('The release sequence must be a positive integer.')
  }

  const patchRange = 65_535
  const totalPatch = basePatch + sequence - 1
  const minor = baseMinor + Math.floor(totalPatch / patchRange)
  const patch = (totalPatch % patchRange) + 1
  if (major > 65_535 || minor > 65_535) {
    throw new Error('The release sequence exceeds the browser extension version range.')
  }
  const androidVersionCode = major * 100_000_000 + minor * 65_536 + patch
  if (!Number.isSafeInteger(androidVersionCode) || androidVersionCode > 2_100_000_000) {
    throw new Error('The release sequence exceeds the Android versionCode range.')
  }
  return { version: `${major}.${minor}.${patch}`, androidVersionCode }
}

async function main() {
  const [, , rawRunNumber, mode] = process.argv
  const result = resolveReleaseVersion(rawRunNumber)
  if (mode === '--github-env') {
    process.stdout.write(
      `PDAO_RELEASE_VERSION=${result.version}\nPDAO_ANDROID_VERSION_CODE=${result.androidVersionCode}\n`,
    )
    return
  }
  if (mode && mode !== '--json') throw new Error('Usage: release-version.mjs [run-number] [--github-env|--json]')
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main()
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
