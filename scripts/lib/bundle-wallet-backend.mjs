import { readFileSync, realpathSync } from 'node:fs'
import { dirname, relative, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

// Only local CommonJS source modules are inlined. AWS SDK/Node imports stay
// runtime requires. This keeps reviewed modules in the existing inline Lambda.
const repository = fileURLToPath(new URL('../../', import.meta.url))
const walletEntry = resolve(repository, 'backend/wallet/handler.cjs')
const billingContract = resolve(repository, 'backend/billing/contract.cjs')
const runtimeImports = new Set(['node:crypto', 'node:net', '@aws-sdk/client-dynamodb',
  '@aws-sdk/client-secrets-manager', '@aws-sdk/client-bedrock-runtime'])
export function bundleWalletBackend(entry) {
  const entryPath = realpathSync(entry)
  const root = dirname(entryPath)
  // Only this reviewed sibling may enter the wallet artifact. In particular,
  // service.cjs, local-harness.cjs and its fixture grants must never be bundled.
  const allowedSibling = entryPath === walletEntry ? billingContract : undefined
  const modules = new Map()
  function collect(file) {
    const path = realpathSync(file)
    const id = relative(root, path).replaceAll('\\', '/')
    if ((id.startsWith('..') || isAbsolute(id)) && path !== allowedSibling) {
      throw new Error('Backend module escapes its scoped import allowlist')
    }
    if (!path.endsWith('.cjs')) throw new Error('Only CommonJS source modules can be bundled')
    if (modules.has(id)) return id
    modules.set(id, '')
    // This intentionally small bundler accepts only literal reviewed requires.
    // Fail the build for computed imports instead of shipping unresolved paths.
    const source = readFileSync(path, 'utf8').replace(/\brequire\s*\(([^)]*)\)/g, (all, argument) => {
      const literal = /^\s*(['"])([^'"\\]+)\1\s*$/.exec(argument)
      if (!literal) throw new Error('Backend imports must be static string literals')
      const child = literal[2]
      if (child.startsWith('./') || child.startsWith('../')) {
        return `__localRequire(${JSON.stringify(collect(resolve(dirname(path), child)))})`
      }
      if (!runtimeImports.has(child)) throw new Error('Unapproved backend runtime import')
      return all
    })
    modules.set(id, source)
    return id
  }
  const entryId = collect(entry)
  return `const __modules = {\n${[...modules].map(([id, code]) =>
    `${JSON.stringify(id)}: function(module, exports, __localRequire) {\n${code}\n}`).join(',\n')}\n};\n` +
    `const __cache = {};\nfunction __localRequire(id) {\n` +
    `if (__cache[id]) return __cache[id].exports;\n` +
    `const module = { exports: {} }; __cache[id] = module;\n` +
    `__modules[id](module, module.exports, __localRequire); return module.exports;\n}\n` +
    `exports.handler = __localRequire(${JSON.stringify(entryId)}).handler;\n`
}
