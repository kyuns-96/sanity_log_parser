import dataMessages from './data.json'

// One file per feature; the key is the Korean text in the source, shared by every place that uses it.
const files = import.meta.glob<Record<string, string>>(['./*.json', '!./data.json'], { eager: true, import: 'default' })

export const messages: Record<string, string> = Object.assign({}, ...Object.values(files))
export { dataMessages }
