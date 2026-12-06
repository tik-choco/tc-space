import { useEffect, useState } from 'preact/hooks'
import { Check, CircleHelp, X } from 'lucide-preact'
import { useTranslation, type TranslationKey } from '../../i18n'
import { inspectAvatar, type AvatarReport } from '../../avatar/share'
import { defaultShareDeps } from '../../avatar/defaultDeps'
import type { AvatarConditions } from '../../avatar/usage'
import { catalogBytes } from '../../storage/catalog'
import type { CatalogItem } from '../uiContract'

const SUMMARY_KEY = {
  distributable: 'avatar.usage.distributable',
  personalOnly: 'avatar.usage.personalOnly',
  unknown: 'avatar.usage.unknown',
} as const satisfies Record<AvatarReport['usage']['distribution'], TranslationKey>

const FIELD_KEY = {
  avatarUser: 'avatar.usage.field.avatarUser',
  violent: 'avatar.usage.field.violent',
  sexual: 'avatar.usage.field.sexual',
  politicalReligious: 'avatar.usage.field.politicalReligious',
  antisocial: 'avatar.usage.field.antisocial',
  commercial: 'avatar.usage.field.commercial',
  credit: 'avatar.usage.field.credit',
  modification: 'avatar.usage.field.modification',
  redistribution: 'avatar.usage.field.redistribution',
} as const satisfies Record<Exclude<keyof AvatarConditions, 'licenseUrl'>, TranslationKey>

const VALUE_KEY: Record<string, TranslationKey> = {
  unknown: 'avatar.usage.value.unknown',
  allow: 'avatar.usage.value.allow',
  deny: 'avatar.usage.value.deny',
  onlyAuthor: 'avatar.usage.value.onlyAuthor',
  licensed: 'avatar.usage.value.licensed',
  everyone: 'avatar.usage.value.everyone',
  personalNonProfit: 'avatar.usage.value.personalNonProfit',
  personalProfit: 'avatar.usage.value.personalProfit',
  corporation: 'avatar.usage.value.corporation',
  required: 'avatar.usage.value.required',
  unnecessary: 'avatar.usage.value.unnecessary',
  prohibited: 'avatar.usage.value.prohibited',
  allowed: 'avatar.usage.value.modified',
  allowedWithRedistribution: 'avatar.usage.value.modifiedRedistribute',
}

const FIELD_ORDER = [
  'avatarUser',
  'redistribution',
  'modification',
  'commercial',
  'credit',
  'violent',
  'sexual',
  'politicalReligious',
  'antisocial',
] as const

function Link({ href, label }: { href: string; label: string }) {
  return (
    <a class="catalog-hint-link" href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  )
}

function ConditionValue({ value }: { value: string }) {
  const { t } = useTranslation()
  const Icon = value === 'unknown' || value === 'licensed' || value === 'onlyAuthor'
    ? CircleHelp
    : value === 'deny' || value === 'prohibited' ? X : Check
  return <><Icon size={14} aria-hidden="true" /> {t(VALUE_KEY[value])}</>
}

/**
 * Usage terms for one avatar: whether it can be shared with other players,
 * the VRoid Hub conditions-of-use items the file states, and whether a
 * licensed stand-in exists for other players to see instead. The model's
 * bytes are only read locally; nothing is sent anywhere from here.
 */
export function AvatarUsageInfo({ item }: { item: CatalogItem }) {
  const { t } = useTranslation()
  const [report, setReport] = useState<{ usage: AvatarReport['usage']; hasFallback: boolean } | 'unavailable' | null>(null)

  useEffect(() => {
    let cancelled = false
    setReport(null)
    void (async () => {
      try {
        const bytes = await catalogBytes(item.cid)
        const { usage, fallback } = await inspectAvatar(bytes, defaultShareDeps)
        if (!cancelled) setReport({ usage, hasFallback: Boolean(fallback) })
      } catch {
        if (!cancelled) setReport('unavailable')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [item.cid])

  if (!report) {
    return <p class="cat-format" role="status">{t('avatar.usage.checking')}</p>
  }
  if (report === 'unavailable') return <p class="cat-format" role="status">{t('avatar.usage.unavailable')}</p>
  const { usage, hasFallback } = report
  const { conditions, library } = usage
  const shared = usage.distribution === 'distributable'
  const localOnly = usage.selfUse === 'allow' && !shared
  const summary = usage.selfUse === 'allow' ? SUMMARY_KEY[usage.distribution] : 'avatar.usage.blocked'
  const overrides = [
    ['selfUse', 'avatar.usage.field.selfUse'],
    ['redistribution', FIELD_KEY.redistribution],
    ['commercial', FIELD_KEY.commercial],
    ['modification', FIELD_KEY.modification],
  ] as const
  return (
    <section class="avatar-usage" aria-label={t('avatar.usage.title')}>
      <h4 class="avatar-usage-title">{t('avatar.usage.title')}</h4>
      <p class={shared ? 'avatar-usage-summary' : 'avatar-usage-summary is-restricted'}>{t(summary)}</p>
      <p class="avatar-usage-fallback">{t(localOnly
        ? hasFallback ? 'avatar.usage.fallbackYes' : 'avatar.usage.fallbackNo'
        : hasFallback ? 'avatar.usage.fallbackAvailable' : 'avatar.usage.fallbackUnavailable')}</p>
      {usage.noMeta && <p class="cat-format">{t('avatar.usage.noMeta')}</p>}
      <h5 class="avatar-usage-title">{t('avatar.usage.metadata')}</h5>
      <dl class="avatar-usage-list">
        {FIELD_ORDER.map((field) => (
          <div class="avatar-usage-row" key={field}>
            <dt>{t(FIELD_KEY[field])}</dt>
            <dd><ConditionValue value={conditions[field]} /></dd>
          </div>
        ))}
        {conditions.licenseUrl && (
          <div class="avatar-usage-row">
            <dt>{t('avatar.license')}</dt>
            <dd><Link href={conditions.licenseUrl} label={t('avatar.usage.link')} /></dd>
          </div>
        )}
      </dl>
      <dl class="avatar-usage-list">
        {(library?.sourceKind || library?.source || library?.sourceUrl) && (
          <div class="avatar-usage-row">
            <dt>{t('avatar.usage.field.source')}</dt>
            <dd>
              {library.sourceKind && t(`avatar.usage.source.${library.sourceKind}`)}{' '}
              {library.sourceUrl ? <Link href={library.sourceUrl} label={library.source ?? t('avatar.usage.link')} /> : library.source}
            </dd>
          </div>
        )}
        {usage.credit && (
          <div class="avatar-usage-row">
            <dt>{t('avatar.usage.field.creditText')}</dt>
            <dd>{usage.credit}</dd>
          </div>
        )}
      </dl>
      {library && (library.termsText || library.termsUrl || overrides.some(([key]) => library[key])) && (
        <>
          <h5 class="avatar-usage-title">{t('avatar.usage.field.individualTerms')}</h5>
          {library.termsText && <p class="avatar-usage-notes">{library.termsText}</p>}
          {library.termsUrl && <Link href={library.termsUrl} label={t('avatar.license')} />}
          <dl class="avatar-usage-list">
            {overrides.map(([key, label]) => library[key] && (
              <div class="avatar-usage-row" key={key}>
                <dt>{t(label)}</dt>
                <dd><ConditionValue value={library[key]} /></dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </section>
  )
}
