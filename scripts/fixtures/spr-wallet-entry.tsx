// Test entry only. The production HTML loads src/main.tsx and its real Auth0 provider.
import { Auth0Context, initialContext } from '@auth0/auth0-react'
import { createRoot } from 'react-dom/client'
import App from '../../src/App'
import '../../src/index.css'

const root = createRoot(document.getElementById('root')!)
function render(owner: string) {
  root.render(<Auth0Context.Provider value={{ ...initialContext, isLoading: false, isAuthenticated: true,
    user: { sub: owner, name: 'Fixture account' },
    getAccessTokenSilently: async (options: { authorizationParams?: { audience?: string } }) => {
      if (options.authorizationParams?.audience !== 'https://wallet.privatedao.org/api') throw Error('Wrong fixture audience')
      document.dispatchEvent(new Event('fixture-token-read'))
      return 'offline-fixture-token'
    },
  }}><App /></Auth0Context.Provider>)
}
render('auth0|fixture-one')
document.addEventListener('fixture-owner-switch', () => render('auth0|fixture-two'))
