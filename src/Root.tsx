import { useEffect, useRef, useState } from 'preact/hooks'
import { App } from './app'
import { useTranslation } from './i18n'
import { suspendMistNode } from './lib/mistNode'
import { publishSpaceSnapshot } from './storage/catalog'

function RealSpaceEntry({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<typeof import('./realspace/RealSpaceMode') | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    void import('./realspace/RealSpaceMode').then(
      (module) => { if (active) setLoaded(module) },
      () => { if (active) setFailed(true) },
    )
    return () => { active = false }
  }, [])

  if (loaded) return <loaded.RealSpaceMode onClose={onClose} />
  return (
    <main class="app-shell">
      <div class="join-screen">
        <div class="join-card">
          <p role={failed ? 'alert' : 'status'}>{t(failed ? 'realSpace.loadError' : 'common.loading')}</p>
          <button type="button" class="btn btn-ghost" onClick={onClose}>{t('preview.exit')}</button>
        </div>
      </div>
    </main>
  )
}

export function Root() {
  const [realSpace, setRealSpace] = useState(() => new URLSearchParams(location.search).get('mode') === 'real-space')
  const [autoResume, setAutoResume] = useState(true)
  const published = useRef(false)
  const resumeNetwork = useRef<(() => void) | null>(null)
  useEffect(() => () => resumeNetwork.current?.(), [])

  useEffect(() => {
    if (realSpace || published.current) return
    published.current = true
    // Refresh older catalogs for tc-storage when the normal app first opens.
    publishSpaceSnapshot()
  }, [realSpace])

  const closeRealSpace = () => {
    const url = new URL(location.href)
    if (url.searchParams.has('mode', 'real-space')) {
      url.search = url.search.slice(1).split('&')
        .filter((param) => new URLSearchParams(param).get('mode') !== 'real-space').join('&')
      history.replaceState(history.state, '', url)
    }
    resumeNetwork.current?.()
    resumeNetwork.current = null
    setAutoResume(false)
    setRealSpace(false)
  }

  return realSpace
    ? <RealSpaceEntry onClose={closeRealSpace} />
    : <App autoResume={autoResume} onOpenRealSpace={() => {
      resumeNetwork.current ??= suspendMistNode()
      setRealSpace(true)
    }} />
}
