import { initializeLanguage } from '@/lib/i18n'

// The dictionary has to be in place before the app modules are evaluated.
void initializeLanguage().then(() => import('./main'))
