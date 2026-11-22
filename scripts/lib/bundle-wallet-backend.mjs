import { readFileSync } from 'node:fs'
import { dirname, relative, resolve, isAbsolute } from 'node:path'

// Only local CommonJS source modules are inlined. AWS SDK/Node imports stay
// runtime requires. This keeps reviewed modules in the existing inline Lambda.
export function bundleWalletBackend(entry) {
  const root = dirname(resolve(entry))
  const modules = new Map()
  function collect(file) {
    const path = resolve(file)
    const id = relative(root, path).replaceAll('\\', '/')
    if (id.startsWith('..') || isAbsolute(id)) throw new Error('Backend module escapes its source directory')
    if (modules.has(id)) return id
    modules.set(id, '')
    const source = readFileSync(path, 'utf8').replace(/require\((['"])(\.\/[^'"]+\.cjs)\1\)/g,
      (_all, _quote, child) => `__localRequire(${JSON.stringify(collect(resolve(dirname(path), child)))})`)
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
