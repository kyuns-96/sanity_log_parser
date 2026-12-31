import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import type { Plugin } from 'vite'

const DICTIONARY = fileURLToPath(new URL('./src/locales/en/', import.meta.url))
const HANGUL = /[가-힣]/
const TRANSLATE = /^(i18n\.)?t$/

/** Production builds list t() keys without English, and Korean written in JSX without t(). */
export function missingEnglish(): Plugin {
  const keys = new Map<string, string>()
  const untranslated: string[] = []
  return {
    name: 'missing-english',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0]
      if (!/\/src\/.*\.tsx?$/.test(file) || !HANGUL.test(code)) return
      const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
      const at = (node: ts.Node) => `${file.slice(file.indexOf('/src/') + 1)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
      const addKey = (node?: ts.Node) => {
        if (!node) return
        if (ts.isStringLiteralLike(node)) { if (HANGUL.test(node.text)) keys.set(node.text, at(node)) }
        else if (ts.isConditionalExpression(node)) { addKey(node.whenTrue); addKey(node.whenFalse) }
      }
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && TRANSLATE.test(node.expression.getText())) addKey(node.arguments[0])
        else if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
          if (node.name.getText() === 'i18nKey') addKey(node.initializer)
          else if (HANGUL.test(node.initializer.text)) untranslated.push(`${at(node)}: ${node.initializer.text}`)
        } else if (ts.isJsxText(node) && HANGUL.test(node.text)) untranslated.push(`${at(node)}: ${node.text.trim()}`)
        else if (ts.isJsxExpression(node) && node.expression && ts.isStringLiteralLike(node.expression) && HANGUL.test(node.expression.text)) {
          if (ts.isJsxAttribute(node.parent) && node.parent.name.getText() === 'i18nKey') addKey(node.expression)
          else untranslated.push(`${at(node)}: ${node.expression.text}`)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    },
    buildEnd(error) {
      if (error) return
      const known = new Set(readdirSync(DICTIONARY).filter(name => name.endsWith('.json') && name !== 'data.json')
        .flatMap(name => Object.keys(JSON.parse(readFileSync(DICTIONARY + name, 'utf8')) as Record<string, string>)))
      const missing = [...keys].filter(([key]) => !known.has(key)).map(([key, place]) => `${place}: ${key}`)
      if (missing.length) this.warn(`${missing.length} t() keys have no English in src/locales/en:\n${missing.join('\n')}`)
      if (untranslated.length) this.warn(`${untranslated.length} Korean texts in JSX are not passed to t():\n${untranslated.join('\n')}`)
    },
  }
}
