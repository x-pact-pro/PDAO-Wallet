export const GOOGLE_TAG_MANAGER_CONTAINER_ID: 'GTM-P4TPG9R3'

export function transformWebTagManagerHtml(html: string, enabled: boolean): string

export function webTagManagerPlugin(enabled?: boolean): {
  name: string
  apply: 'build'
  transformIndexHtml(html: string): string
}
