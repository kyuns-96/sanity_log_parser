import { Check, ChevronsUpDown, LogOut } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'
import { useTranslation } from 'react-i18next'
import { ColorModeChoices } from '@/components/layout/ColorModeControl'
import { setLanguage } from '@/lib/i18n'

/** Each language is named in itself, so the person who needs it can read it. */
const LANGUAGES = [{ value: 'ko', label: '한국어' }, { value: 'en', label: 'English' }] as const

/** The signed-in person; the settings used once in a while and sign-out open from the name. */
export default function AccountMenu({ name, mode, compact, signingOut, onSignOut, onPoint, onLeave }: {
  name: string
  mode: string
  compact: boolean
  signingOut: boolean
  onSignOut: () => void
  onPoint: (label: string, element: HTMLElement) => void
  onLeave: () => void
}) {
  const { t, i18n } = useTranslation()
  const label = `${name} (${mode})`
  return <DropdownMenu.Root modal={false} onOpenChange={onLeave}>
    <DropdownMenu.Trigger asChild>
      <button
        type="button"
        className="atlas-account-trigger"
        aria-label={t('{{name}} 계정 메뉴', { name })}
        title={compact ? undefined : label}
        onMouseEnter={event => onPoint(label, event.currentTarget)}
        onMouseLeave={onLeave}
        onFocus={event => onPoint(label, event.currentTarget)}
        onBlur={onLeave}
      >
        <span className="atlas-avatar" aria-hidden="true">{name.slice(0, 2)}</span>
        <span className="atlas-account-name"><strong>{name}</strong><small>{mode}</small></span>
        <ChevronsUpDown className="atlas-account-caret" size={14} aria-hidden="true" />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="color-mode-menu atlas-account-menu" side={compact ? 'right' : 'top'} align={compact ? 'end' : 'start'} sideOffset={7} collisionPadding={12}>
        <DropdownMenu.Label className="color-mode-label">{t('언어')}</DropdownMenu.Label>
        <DropdownMenu.RadioGroup value={i18n.language} onValueChange={value => void setLanguage(value as 'ko' | 'en')}>
          {LANGUAGES.map(language => <DropdownMenu.RadioItem className="color-mode-option" key={language.value} value={language.value} lang={language.value}>
            <span>{language.label}</span>
            <DropdownMenu.ItemIndicator className="color-mode-selected"><Check size={15} aria-hidden="true" /></DropdownMenu.ItemIndicator>
          </DropdownMenu.RadioItem>)}
        </DropdownMenu.RadioGroup>
        <DropdownMenu.Separator className="atlas-account-separator" />
        <ColorModeChoices />
        <DropdownMenu.Separator className="atlas-account-separator" />
        <DropdownMenu.Item className="color-mode-option" disabled={signingOut} onSelect={onSignOut}>
          <LogOut size={16} aria-hidden="true" /><span>{t('로그아웃')}</span>
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}
