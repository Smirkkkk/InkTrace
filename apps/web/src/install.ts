/**
 * InkTrace as a desktop app: Chrome and Edge install it as an app with its
 * own window and icon (macOS, Windows, Linux); Safari adds it to the Dock
 * from its File menu. Nothing to sign or download: it is the same web app,
 * talking to the same server.
 */
interface InstallPrompt extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: InstallPrompt | null = null
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferred = e as InstallPrompt
})
window.addEventListener('appinstalled', () => (deferred = null))

/** already running as an installed app */
export const installedApp = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

/** Ask the browser to install; 'manual' when it can't prompt (Safari, Firefox, or already offered). */
export async function installApp(): Promise<'accepted' | 'dismissed' | 'manual'> {
  if (!deferred) return 'manual'
  const p = deferred
  deferred = null
  await p.prompt()
  return (await p.userChoice).outcome
}
