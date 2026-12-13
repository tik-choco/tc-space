import { X } from 'lucide-preact'
import type { RefObject } from 'preact'
import { useState } from 'preact/hooks'
import { useTranslation } from '../i18n'
import { MAX_COMPANION_INPUT } from './client'
import { canPrepareErrand, hasActiveTurn, validCompanionInput, type CompanionActionResult } from './session'
import type { CompanionUI } from './useCompanion'
import './companion.css'

type Props = {
  id: string
  dialog: RefObject<HTMLDialogElement>
  onClose: () => void
  companion: CompanionUI
}

export function CompanionPanel({ id, dialog, onClose, companion }: Props) {
  const { t } = useTranslation()
  const [memo, setMemo] = useState('')
  const [message, setMessage] = useState('')
  const [actionError, setActionError] = useState<Extract<CompanionActionResult, { ok: false }> | null>(null)
  const { snapshot, session } = companion
  const { state, status, stale, busy } = snapshot
  const errand = state?.errand
  const envelope = state?.envelope
  const holder = state?.control.holder
  const canAct = status === 'online' && !busy
  const canSay = canAct && !!state && state.link.mode === 'live' && !hasActiveTurn(state)
  const error = companion.inputError ?? snapshot.error ?? actionError?.code
  const showConnect = !state || status === 'unauthorized'

  const act = async (result: Promise<CompanionActionResult> | undefined, onSuccess?: () => void) => {
    setActionError(null)
    const outcome = await result
    if (outcome?.ok) onSuccess?.()
    else if (outcome) setActionError(outcome)
  }

  return (
    <dialog id={id} ref={dialog} class="cp-dialog" aria-labelledby={`${id}-title`} onClose={onClose}
      data-testid="cp-panel" data-status={status} data-version={state?.version ?? ''} data-link={state?.link.mode ?? ''}>
      <div class="cp-sheet">
        <header class="cp-header">
          <div class="cp-heading">
            <h2 id={`${id}-title`}>{t('companion.title')}</h2>
            <button type="button" class="btn btn-ghost cp-close" data-testid="cp-close" autoFocus
              aria-label={t('common.close')} onClick={() => dialog.current?.close()}><X size={19} aria-hidden="true" /></button>
          </div>
          {error && <p class="cp-error" role="alert" data-testid="cp-error">
            {t(`companion.error.${error}`).replace('{origin}', () => window.location.origin)}
            {error === 'control_held' && actionError?.holder && <span class="cp-text"> {actionError.holder}</span>}
          </p>}
        </header>
        <div class="cp-scroll">
          {status === 'offline' && <p class="cp-offline" role="status">
            {t(stale ? 'companion.offlineStale' : 'companion.offline')}
          </p>}
          {showConnect && <form class="cp-section" onSubmit={(event) => {
            event.preventDefault()
            setActionError(null)
            companion.connect()
          }}>
            <p>{t('companion.intro')}</p>
            <label class="field">
              <span class="field-label">{t('companion.address')}</span>
              <input type="text" inputMode="url" class="input" autoComplete="off" spellcheck={false} maxLength={2048}
                data-testid="cp-address" value={companion.address} disabled={status === 'connecting'}
                onInput={(event) => companion.setAddress(event.currentTarget.value)} />
            </label>
            <label class="field">
              <span class="field-label">{t('companion.token')}</span>
              <input type="password" class="input" autoComplete="off" spellcheck={false}
                data-testid="cp-token" value={companion.token} disabled={status === 'connecting'}
                onInput={(event) => companion.setToken(event.currentTarget.value)} />
            </label>
            <button type="submit" class="btn btn-primary" data-testid="cp-connect" disabled={status === 'connecting'}>
              {t(status === 'connecting' ? 'companion.connecting' : 'companion.connect')}
            </button>
          </form>}
          {state && <>
            <section class="cp-section cp-state" aria-label={t('companion.connection')}>
              <div class="cp-state-heading">
                <h3 class="cp-text">{state.companion.name}</h3>
                <span class="cp-link" data-mode={state.link.mode}>{t(`companion.${state.link.mode}`)}</span>
              </div>
              {state.link.reason && <p class="cp-text cp-dim">{state.link.reason}</p>}
              <dl class="cp-details">
                <dt>{t('companion.device')}</dt><dd>{state.you.name}</dd>
                <dt>{t('companion.control')}</dt>
                <dd>{state.control.yours ? t('companion.thisDevice') : holder?.name ?? t('companion.noControl')}</dd>
              </dl>
              {holder && !state.control.yours && <button type="button" class="btn btn-ghost" data-testid="cp-takeover"
                disabled={!canAct} onClick={() => void act(session?.takeOver())}>{t('companion.takeOver')}</button>}
            </section>
            <section class="cp-section" aria-labelledby={`${id}-errand`}>
              <h3 id={`${id}-errand`}>{t('companion.errand')}</h3>
              {errand && <div class="cp-card" data-testid="cp-errand" data-state={errand.state} data-errand-id={errand.id}>
                <p>{t(`companion.errand.${errand.state}`)}</p>
                {errand.state === 'draft' && <>
                  <p class="cp-text cp-preview" data-testid="cp-preview">{errand.preview.body}</p>
                  <dl class="cp-details">
                    <dt>{t('companion.channel')}</dt><dd>{errand.preview.channel}</dd>
                    <dt>{t('companion.model')}</dt><dd>{errand.preview.model}</dd>
                    <dt>{t('companion.vm')}</dt><dd>{errand.preview.vm}</dd>
                  </dl>
                  <div class="cp-actions">
                    <button type="button" class="btn btn-primary" data-testid="cp-confirm" disabled={!canAct}
                      onClick={() => void act(session?.confirm(errand.id, errand.preview.digest))}>{t('companion.confirm')}</button>
                    <button type="button" class="btn btn-ghost" data-testid="cp-cancel" disabled={!canAct}
                      onClick={() => void act(session?.cancel(errand.id))}>{t('companion.cancel')}</button>
                  </div>
                </>}
                {errand.error && <p class="cp-text">{errand.error}</p>}
              </div>}
              {canPrepareErrand(state) && <form class="cp-form" onSubmit={(event) => {
                event.preventDefault()
                void act(session?.prepare(memo), () => setMemo(''))
              }}>
                <label class="field">
                  <span class="field-label">{t('companion.memo')}</span>
                  <textarea class="input" rows={3} maxLength={MAX_COMPANION_INPUT} data-testid="cp-memo" value={memo}
                    disabled={busy} onInput={(event) => setMemo(event.currentTarget.value)} />
                </label>
                <button type="submit" class="btn btn-ghost" data-testid="cp-prepare"
                  disabled={!canAct || !validCompanionInput(memo)}>{t('companion.prepare')}</button>
              </form>}
            </section>
            {envelope && <section class="cp-section cp-envelope" data-testid="cp-envelope"
              data-envelope-id={envelope.id} data-opened={String(envelope.opened)} aria-labelledby={`${id}-envelope`}>
              <h3 id={`${id}-envelope`}>{t(envelope.opened ? 'companion.envelope' : 'companion.unopened')}</h3>
              {envelope.opened ? <>
                <p class="cp-text cp-preview" data-testid="cp-envelope-result">{envelope.result}</p>
                <dl class="cp-details">
                  <dt>{t('companion.vm')}</dt><dd>{envelope.source.vm}</dd>
                  <dt>{t('companion.model')}</dt><dd>{envelope.source.model}</dd>
                </dl>
              </> : <button type="button" class="btn btn-primary" data-testid="cp-envelope-open" disabled={!canAct}
                onClick={() => void act(session?.open(envelope.id))}>{t('companion.openEnvelope')}</button>}
            </section>}
            <section class="cp-section" aria-labelledby={`${id}-conversation`}>
              <h3 id={`${id}-conversation`}>{t('companion.conversation')}</h3>
              {state.conversation.length > 0 && <ul class="cp-turns">
                {state.conversation.map((turn) => <li key={turn.id} class="cp-card" data-testid="cp-turn"
                  data-turn-id={turn.id} data-state={turn.state}>
                  <p class="cp-text cp-dim">{turn.device}</p>
                  <p class="cp-text">{turn.text}</p>
                  <p class="cp-dim">{t(`companion.turn.${turn.state}`)}</p>
                  {turn.reply !== null && <p class="cp-text cp-preview">{turn.reply}</p>}
                  {turn.error && <p class="cp-text">{turn.error}</p>}
                </li>)}
              </ul>}
              <form class="cp-form" onSubmit={(event) => {
                event.preventDefault()
                void act(session?.say(message), () => setMessage(''))
              }}>
                <label class="field">
                  <span class="field-label">{t('companion.message')}</span>
                  <textarea class="input" rows={2} maxLength={MAX_COMPANION_INPUT} data-testid="cp-say-input" value={message}
                    disabled={!canSay} onInput={(event) => setMessage(event.currentTarget.value)} />
                </label>
                <button type="submit" class="btn btn-primary" data-testid="cp-say"
                  disabled={!canSay || !validCompanionInput(message)}>{t('companion.say')}</button>
              </form>
            </section>
          </>}
          {(status !== 'disconnected' || companion.didDisconnect) && <div class="cp-section cp-disconnect">
            {status !== 'disconnected' && <button type="button" class="btn btn-ghost" data-testid="cp-disconnect" onClick={() => {
              companion.disconnect()
              setActionError(null)
              setMemo('')
              setMessage('')
            }}>{t('companion.disconnect')}</button>}
            <p class="cp-dim">{t('companion.unpair')}</p>
          </div>}
        </div>
        <footer class="cp-footer" data-testid="cp-position-note">{t(state?.spot && status === 'online' ? 'companion.spotNote' : 'companion.positionNote')}</footer>
      </div>
    </dialog>
  )
}
