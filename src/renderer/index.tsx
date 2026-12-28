import '@boundaryapp/ui/fonts.css'
import '../index.css'
import { initTheme } from './theme'
import { initReplyText } from './replyText'
import { startRendererCrashReports } from './crashReports'

// Product chrome uses inset macOS traffic lights; CSS reserves room for them.
if (navigator.userAgent.includes('Macintosh')) {
  document.documentElement.dataset.platform = 'darwin'
}

initTheme()
initReplyText()
void startRendererCrashReports(window.electronAPI?.crashReports, () => import('@sentry/electron/renderer'))

void import('./product/mount')
  .then((m) => m.mount())
  .catch((error: unknown) => console.error('[renderer] the app UI did not load:', error))
