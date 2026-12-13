import type { CapacitorConfig } from '@capacitor/cli'

const qaInstall = process.env.PDAO_ANDROID_QA_INSTALL === 'true'
const qaPackage = process.env.PDAO_ANDROID_QA_PACKAGE

if (qaInstall && qaPackage !== 'com.pdaowallet.qa') {
  throw new Error('Android QA builds must use the isolated com.pdaowallet.qa package ID.')
}

const config: CapacitorConfig = {
  appId: qaInstall ? qaPackage : 'com.pdaowallet',
  appName: 'PDAO Wallet',
  webDir: 'dist',
  android: {
    allowMixedContent: false,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 700,
      backgroundColor: '#080f1a',
      showSpinner: false,
      androidScaleType: 'CENTER_CROP',
    },
  },
}

export default config
