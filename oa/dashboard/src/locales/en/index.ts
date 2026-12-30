import serverMessages from './server.json'

// One file per feature; the key is the Korean source text, shared by every place that uses it.
const files = import.meta.glob<Record<string, string>>(['./*.json', '!./server.json'], { eager: true, import: 'default' })

export const messages: Record<string, string> = Object.assign({}, ...Object.values(files))
export { serverMessages }
