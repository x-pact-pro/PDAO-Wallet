import fs from 'node:fs'

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8')
const app = read('../src/App.tsx')
const delegatedTrading = read('../src/DelegatedTrading.tsx')
const main = read('../src/main.tsx')
const vault = read('../src/lib/walletVault.ts')
const config = read('../public/pdao-config.js')

if (!main.includes('cacheLocation="memory"')) {
  throw new Error('Auth0 must keep browser tokens in memory only')
}
if (!main.includes("scope: 'openid profile email'")) {
  throw new Error('Human Auth0 scope must remain limited to identity claims')
}
if (/fetch\([^)]*(?:phrase|passphrase|privateKey|secretKey)/i.test(app) || /fetch\([^)]*(?:phrase|passphrase|privateKey|secretKey)/i.test(vault)) {
  throw new Error('Recovery phrases, passphrases, and private keys must never be sent through fetch')
}
if (/loginWithRedirect\([^)]*(?:phrase|passphrase|privateKey|secretKey)/i.test(app)) {
  throw new Error('Wallet secrets must never enter Auth0 login')
}
if (!config.includes('enabled: false') || !config.includes('resourceId:')) {
  throw new Error('Descope agent access must remain explicitly disabled until scoped-token verification')
}
if (!app.includes('Orders run only after the owner signs a limited mandate') ||
    !delegatedTrading.includes('owner reviews and signs the complete mandate before the local executor can send orders') ||
    !delegatedTrading.includes('If activation succeeds, the local executor starts immediately while the dedicated wallet remains unlocked')) {
  throw new Error('Automated trading must be described as owner-authorized, bounded, and locally signed')
}

console.log('security boundary checks passed')
