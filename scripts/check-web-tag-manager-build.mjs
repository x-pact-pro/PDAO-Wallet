import { readFile } from 'node:fs/promises'
import { GOOGLE_TAG_MANAGER_CONTAINER_ID } from './web-tag-manager.mjs'

const file = process.argv[2] || 'dist/index.html'
const html = await readFile(file, 'utf8')
const webBuild = process.env.PDAO_BUILD_SURFACE === 'web'
const occurrences = (html.match(new RegExp(GOOGLE_TAG_MANAGER_CONTAINER_ID, 'g')) ?? []).length

if (webBuild) {
  const head = html.slice(0, html.indexOf('</head>'))
  if (occurrences !== 2 || !head.includes(GOOGLE_TAG_MANAGER_CONTAINER_ID) ||
      !html.includes('https://www.googletagmanager.com/gtm.js?id=') ||
      !html.includes(`https://www.googletagmanager.com/ns.html?id=${GOOGLE_TAG_MANAGER_CONTAINER_ID}`)) {
    throw new Error(`Web build must contain the complete ${GOOGLE_TAG_MANAGER_CONTAINER_ID} installation`)
  }
} else if (occurrences !== 0 || html.includes('googletagmanager')) {
  throw new Error(`${GOOGLE_TAG_MANAGER_CONTAINER_ID} must not be packaged in extension, Android, or desktop builds`)
}

console.log(`Google Tag Manager boundary verified for ${webBuild ? 'web' : 'non-web'} build`)
