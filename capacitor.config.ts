import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.pdaowallet',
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
