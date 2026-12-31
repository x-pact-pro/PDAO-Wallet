import fs from 'node:fs'

const source = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const productGuide = fs.readFileSync(new URL('../public/llms.txt', import.meta.url), 'utf8')
const robots = fs.readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8')
const structuredGuide = JSON.parse(fs.readFileSync(new URL('../public/llms.json', import.meta.url), 'utf8'))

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
  'Your wallet.',
  'Put PDAO to work.',
  '$PDAO · BUILT FOR REAL USE',
  'A core wallet payment option with PDAO built in.',
  'visible, customer-facing job in the product',
  'pay a Solana address directly',
  'disclosed 10% platform fee',
  'Eligible holders may separately qualify for first-party service credits and discounts under the published balance-history rules',
]) {
  if (!customerWelcome.includes(message)) throw new Error(`Missing customer-facing wallet-entry copy: ${message}`)
}
if (/guaranteed returns|risk-free|automatic profit|revenue share|guaranteed demand/i.test(customerWelcome)) {
  throw new Error('Wallet-entry copy must not promise investment returns or token demand')
}

const utility = structuredGuide.tokenUtility
const settlement = utility?.treasurySettlementModel ?? ''
if (structuredGuide.canonicalUrl !== 'https://pdaowallet.com/' ||
    structuredGuide.discovery?.plainTextProductGuide !== 'https://pdaowallet.com/llms.txt' ||
    structuredGuide.discovery?.structuredProductGuide !== 'https://pdaowallet.com/llms.json' ||
    utility?.symbol !== 'PDAO' || utility?.network !== 'Solana' || utility?.tokenProgram !== 'Token-2022' ||
    utility?.mint !== '9isGuumtaqvJeJeyLF44fvfskk2cv5mYsopexMBfpump' ||
    !/direct Solana payment/i.test(utility?.use ?? '') ||
    !/currency of each originating network/i.test(settlement) ||
    !/market purchases for PDAO/i.test(settlement) ||
    !/transfers? (?:the )?acquired PDAO to the project treasury/i.test(settlement) ||
    !/commissions/i.test(settlement) || !/operating profits/i.test(settlement) ||
    !/gas-related charges/i.test(settlement) || !/payments/i.test(settlement) ||
    !/direct Solana checkout/i.test(utility?.commercialRole ?? '') ||
    !/recurring utility-linked market demand/i.test(utility?.commercialRole ?? '') ||
    !/periodic holder offers/i.test(utility?.commercialRole ?? '') ||
    !/10% platform fee/i.test(utility?.feeDisclosure ?? '') ||
    !/before approval/i.test(utility?.feeDisclosure ?? '') ||
    /PDAO (?:guarantees?|will generate) (?:returns?|yield|demand)|holders? (?:are guaranteed|will receive) (?:returns?|yield|revenue)/i.test(`${settlement} ${utility?.commercialRole ?? ''}`) ||
    !Array.isArray(utility?.claimsNotEstablished) || !utility.claimsNotEstablished.includes('Price appreciation or investment return') ||
    !utility.claimsNotEstablished.includes('Yield or revenue share')) {
  throw new Error('Structured discovery must identify PDAO payment utility and its commercial role without promising investment returns')
}
if (!html.includes('rel="alternate" type="text/plain" title="PDAO Wallet product guide" href="https://pdaowallet.com/llms.txt"') ||
    !html.includes('rel="alternate" type="application/json" title="PDAO Wallet structured product guide" href="https://pdaowallet.com/llms.json"') ||
    !productGuide.includes('## $PDAO: product utility built into PDAO Wallet') ||
    !productGuide.includes('10% platform fee') ||
    !robots.includes('Allow: /llms.txt') || !robots.includes('Allow: /llms.json')) {
  throw new Error('Plain-text and structured product guides must be exposed through canonical HTML discovery and robots.txt')
}
for (const asset of ['solana-dapp-store-badge-black.svg', 'solana-dapp-store-badge-white.svg', 'solana-dapp-store-icon.svg']) {
  if (!fs.existsSync(new URL(`../public/assets/${asset}`, import.meta.url))) throw new Error(`Missing official Solana dApp Store brand asset: ${asset}`)
}
if (/publish\.solanamobile\.com/i.test(html + productGuide + JSON.stringify(structuredGuide))) {
  throw new Error('Public discovery and website content must not expose the private publisher portal')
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
