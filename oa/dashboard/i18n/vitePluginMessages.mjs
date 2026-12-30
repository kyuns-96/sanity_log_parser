import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import koreanMessages from './babelPluginMessages.mjs'

const dictionaryDirectory = fileURLToPath(new URL('../src/locales/en/', import.meta.url))
const RUNTIME_FILES = /\/src\/lib\/(i18n|translateServerText)\.ts$/
const used = new Map()

/** `babel` option for @vitejs/plugin-react. */
export const koreanMessagesBabel = id => RUNTIME_FILES.test(id.split('?')[0]) ? {} : {
  plugins: [[koreanMessages, { onMessage: ({ key, filename }) => used.set(key, filename) }]],
}

/** Production builds list Korean text that has no English entry; it is shown in Korean until added. */
export function missingMessagesReport() {
  return {
    name: 'missing-english-messages',
    apply: 'build',
    buildEnd(error) {
      if (error) return
      const known = new Set(readdirSync(dictionaryDirectory).filter(name => name.endsWith('.json'))
        .flatMap(name => Object.keys(JSON.parse(readFileSync(dictionaryDirectory + name, 'utf8')))))
      const missing = [...used].filter(([key]) => !known.has(key))
      if (missing.length) this.warn(`${missing.length} Korean messages have no English text in src/locales/en:\n${missing.slice(0, 50).map(([key, file]) => `  ${file}: ${key}`).join('\n')}`)
    },
  }
}
