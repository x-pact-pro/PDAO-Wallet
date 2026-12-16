import fs from 'node:fs'

const source = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')

if (/wallets\.map\(wallet => connectSolanaWallet\(wallet, true\)/.test(source)) {
  throw new Error('Wallet discovery must not trigger an authorization request')
}

const directLoginCalls = source.match(/loginWithRedirect\(/g) ?? []
if (directLoginCalls.length !== 1) {
  throw new Error(`All human sign-in entry points must use the single guarded helper (found ${directLoginCalls.length} calls)`)
}

if (!source.includes('authRequestInFlight.current')) {
  throw new Error('Human sign-in must have a duplicate-request guard')
}
if (!source.includes("sessionStorage.setItem('pdao-entered', '1')\n    setWelcome(false)")) {
  throw new Error('A completed Auth0 session must leave the onboarding screen without another sign-in action')
}

if (!source.includes('id="main-content"') || !source.includes('className="skip-link"')) {
  throw new Error('Main content must expose a keyboard skip target')
}

for (const label of ['Continue with Google', 'Create wallet', 'Import wallet', 'Connect a wallet']) {
  if (!source.includes(label)) throw new Error(`Missing onboarding choice: ${label}`)
}
if (source.includes('Continue with email') || source.includes('Create an account')) {
  throw new Error('Workspace sign-in must use Google only; first-time Google sign-in creates the account')
}

const welcomeWiring = source.match(/<Welcome\b[\s\S]*?\/>/)?.[0] ?? ''
const customerWelcome = source.match(/function Welcome\b[\s\S]*?\n}/)?.[0] ?? ''
for (const message of [
  'Get started',
  'Choose how to access your wallet: create one, import one, connect an existing wallet, or continue without signing in.',
]) {
  if (!customerWelcome.includes(message)) throw new Error(`Missing customer-facing wallet-entry copy: ${message}`)
}
if (/One wallet for every move|Swap, send and pay from one wallet|You review and approve every transaction|A clearer view of your wallet|A better home for your crypto|A simpler way to manage crypto|Your wallet\. Your call\.|Your crypto, on your terms\.|Your crypto, under your control\.|self-custody|make swaps/.test(customerWelcome)) {
  throw new Error('Promotional or technical wallet-entry copy must not return to the customer welcome screen')
}
if (customerWelcome.includes('pdao-entry-security')) {
  throw new Error('The wallet-entry screen must keep its safety detail concise')
}
if (!welcomeWiring.includes("onGoogle={() => startHumanSignIn('google-oauth2')}")) {
  throw new Error('Google onboarding must use the guarded Auth0 sign-in helper')
}
for (const localEntry of ["onCreateWallet={() => enterOnDeviceWallets('create')}", "onRestoreWallet={() => enterOnDeviceWallets('restore')}", "onConnectWeb3={() => enter('wallet')}"]) {
  if (!welcomeWiring.includes(localEntry)) throw new Error(`Wallet onboarding must not require Auth0: ${localEntry}`)
}
const onDeviceEntry = source.match(/const enterOnDeviceWallets = \([^)]*\) => \{([^}]+)\}/)?.[1] ?? ''
if (!onDeviceEntry.includes('welcomeWalletAction.current = action') || !onDeviceEntry.includes('setOpenOnDeviceTools(true)') || !onDeviceEntry.includes("enter('wallet')") || onDeviceEntry.includes('startHumanSignIn')) {
  throw new Error('Create and restore onboarding must open the on-device tools without signing in')
}
if (/on(?:CreateWallet|RestoreWallet|ConnectWeb3)=\{\(\) => startHumanSignIn/.test(welcomeWiring)) {
  throw new Error('Wallet onboarding must never trigger human sign-in')
}

console.log('onboarding boundary checks passed')
