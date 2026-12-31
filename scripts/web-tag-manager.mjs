export const GOOGLE_TAG_MANAGER_CONTAINER_ID = 'GTM-P4TPG9R3'

const HEAD_MARKER = '<!-- PDAO_WEB_GTM_HEAD -->'
const BODY_MARKER = '<!-- PDAO_WEB_GTM_BODY -->'

const HEAD_SNIPPET = `<!-- Google Tag Manager -->
    <script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
    new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
    j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
    'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
    })(window,document,'script','dataLayer','${GOOGLE_TAG_MANAGER_CONTAINER_ID}');</script>
    <!-- End Google Tag Manager -->`

const BODY_SNIPPET = `<!-- Google Tag Manager (noscript) -->
    <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GOOGLE_TAG_MANAGER_CONTAINER_ID}"
    height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>
    <!-- End Google Tag Manager (noscript) -->`

function replaceExactlyOnce(html, marker, replacement) {
  const first = html.indexOf(marker)
  if (first === -1 || html.indexOf(marker, first + marker.length) !== -1) {
    throw new Error(`Expected exactly one ${marker} marker in index.html`)
  }
  return html.replace(marker, replacement)
}

export function transformWebTagManagerHtml(html, enabled) {
  const hasHeadMarker = html.includes(HEAD_MARKER)
  const hasBodyMarker = html.includes(BODY_MARKER)

  // Focused tests and non-web package builds may provide a minimal HTML
  // entry. They are outside the web surface and must not inherit GTM or
  // require the production web template markers.
  if (!enabled && !hasHeadMarker && !hasBodyMarker) return html

  const headReplacement = enabled ? HEAD_SNIPPET : ''
  const bodyReplacement = enabled ? BODY_SNIPPET : ''
  return replaceExactlyOnce(
    replaceExactlyOnce(html, HEAD_MARKER, headReplacement),
    BODY_MARKER,
    bodyReplacement,
  )
}

export function webTagManagerPlugin(enabled = process.env.PDAO_BUILD_SURFACE === 'web') {
  return {
    name: 'pdao-web-only-google-tag-manager',
    apply: 'build',
    transformIndexHtml(html) {
      return transformWebTagManagerHtml(html, enabled)
    },
  }
}
