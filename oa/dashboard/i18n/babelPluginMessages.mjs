// Rewrites Korean UI text into lookups at build time, so source files keep plain Korean:
//   '저장'            -> t('저장')
//   `총 ${n}개`       -> t('총 {0}개', [n])
//   <p>총 {n}개</p>   -> <p>{tx('총 {0}개', [n])}</p>
// The Korean text is the dictionary key (src/locales/en/*.json). Write `/* i18n-ignore */` directly
// before a literal that is data (server value, stored key, parser input) rather than UI text.
const HANGUL = /[가-힣]/
const RUNTIME = '@/lib/i18n'
const RUNTIME_NAMES = { t: '_i18nT', tx: '_i18nTx', locale: '_i18nLocale' }

export const hasKorean = text => HANGUL.test(text)

// Same whitespace rules React applies to JSX text.
function cleanJsxText(raw) {
  const lines = raw.split(/\r\n|\n|\r/)
  return lines.map((line, index) => {
    let text = line.replace(/\t/g, ' ')
    if (index > 0) text = text.replace(/^ +/, '')
    if (index < lines.length - 1) text = text.replace(/ +$/, '')
    return text
  }).filter(Boolean).join(' ')
}

const escapeBraces = text => text.replace(/\{(\d+)\}/g, '{{$1}}')
const splitEdges = text => {
  const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)
  return { lead, body, trail }
}

export default function koreanMessages({ types: t }, { onMessage } = {}) {
  const ignored = node => node.leadingComments?.some(comment => comment.value.includes('i18n-ignore'))

  function lookup(state, path, helper, key, args) {
    onMessage?.({ key, helper, args, node: path.node, path, filename: state.filename })
    state.i18nUsed.add(helper)
    return t.callExpression(t.identifier(RUNTIME_NAMES[helper]),
      [t.stringLiteral(key), ...(args.length ? [t.arrayExpression(args)] : [])])
  }

  // Leading/trailing whitespace is layout, not message content; keep it outside the key.
  function textCall(state, path, text, args) {
    const { lead, body, trail } = splitEdges(text)
    let result = lookup(state, path, 't', body, args)
    if (lead) result = t.binaryExpression('+', t.stringLiteral(lead), result)
    if (trail) result = t.binaryExpression('+', result, t.stringLiteral(trail))
    return result
  }

  const isText = node => t.isStringLiteral(node) || t.isTemplateLiteral(node)
  const flatten = node => t.isBinaryExpression(node, { operator: '+' }) && !node.extra?.parenthesized
    ? [...flatten(node.left), node.right] : [node]

  function appendTemplate(parts, node) {
    node.quasis.forEach((quasi, index) => {
      parts.push(quasi.value.cooked ?? quasi.value.raw)
      if (index < node.expressions.length) parts.push(node.expressions[index])
    })
  }

  function compose(parts) {
    const args = []
    const text = parts.map(part => typeof part === 'string' ? escapeBraces(part) : `{${args.push(part) - 1}}`).join('')
    return { text, args }
  }
  const partsHaveKorean = parts => parts.some(part => typeof part === 'string' && HANGUL.test(part))

  function rewriteChildren(path, state) {
    const { children } = path.node
    if (!children.some(child => t.isJSXText(child) && HANGUL.test(child.value))) return
    let items = children.map(child => t.isJSXText(child) ? cleanJsxText(child.value) : child)
      .filter(child => typeof child === 'string' ? child : !(t.isJSXExpressionContainer(child) && t.isJSXEmptyExpression(child.expression)))
    // {' '} is text; icons at either edge stay outside the message.
    items = items.map(child => t.isJSXExpressionContainer(child) && t.isStringLiteral(child.expression) && !child.expression.value.trim() ? child.expression.value : child)
    const outside = child => typeof child === 'string' ? !child.trim() : t.isJSXElement(child) && child.openingElement.selfClosing
    let start = 0
    let end = items.length
    while (start < end && outside(items[start])) start += 1
    while (end > start && outside(items[end - 1])) end -= 1
    const asChild = child => typeof child === 'string' ? t.jsxExpressionContainer(t.stringLiteral(child)) : child
    const parts = items.slice(start, end).map(child => typeof child === 'string' ? child
      : t.isJSXExpressionContainer(child) ? child.expression
        : child)
    if (parts.some(part => t.isJSXSpreadChild(part))) return
    const { text, args } = compose(parts)
    const { lead, body, trail } = splitEdges(text)
    const tag = path.node.openingElement?.name.name
    const helper = args.length && tag !== 'option' && tag !== 'title' ? 'tx' : 't'
    const message = t.jsxExpressionContainer(lookup(state, path, helper, body, args))
    path.node.children = [
      ...items.slice(0, start).map(asChild),
      ...(lead ? [asChild(lead)] : []), message, ...(trail ? [asChild(trail)] : []),
      ...items.slice(end).map(asChild),
    ]
  }

  return {
    name: 'korean-messages',
    visitor: {
      Program: {
        enter(path, state) { state.i18nUsed = new Set() },
        exit(path, state) {
          if (!state.i18nUsed.size) return
          path.unshiftContainer('body', t.importDeclaration([...state.i18nUsed].map(name =>
            t.importSpecifier(t.identifier(RUNTIME_NAMES[name]), t.identifier(name))), t.stringLiteral(RUNTIME)))
        },
      },
      JSXElement: rewriteChildren,
      JSXFragment: rewriteChildren,
      JSXAttribute(path, state) {
        const { value } = path.node
        if (!t.isStringLiteral(value) || !HANGUL.test(value.value)) return
        path.node.value = t.jsxExpressionContainer(textCall(state, path, escapeBraces(value.value), []))
      },
      BinaryExpression(path, state) {
        if (path.node.operator !== '+') return
        if (ignored(path.node)) return path.skip()
        const operands = flatten(path.node)
        const first = operands.findIndex(isText)
        if (first < 0 || operands.some(ignored)) return
        // Operands before the first text may be numeric addition: keep them as one value.
        const head = first > 1 ? [operands.slice(0, first).reduce((left, right) => t.binaryExpression('+', left, right))] : operands.slice(0, first)
        const parts = [...head]
        for (const operand of operands.slice(first)) {
          if (t.isStringLiteral(operand)) parts.push(operand.value)
          else if (t.isTemplateLiteral(operand)) appendTemplate(parts, operand)
          else parts.push(operand)
        }
        if (!partsHaveKorean(parts)) return
        const { text, args } = compose(parts)
        path.replaceWith(textCall(state, path, text, args))
      },
      TemplateLiteral(path, state) {
        if (ignored(path.node)) return path.skip()
        if (path.parentPath.isTaggedTemplateExpression() || path.parentPath.isTSLiteralType()) return
        const parts = []
        appendTemplate(parts, path.node)
        if (!partsHaveKorean(parts)) return
        const { text, args } = compose(parts)
        path.replaceWith(textCall(state, path, text, args))
      },
      // AI command prompts are parsed by the local engine: they stay Korean and are translated on display.
      ObjectProperty(path) {
        if (!path.node.computed && t.isIdentifier(path.node.key, { name: 'prompt' })) path.skipKey('value')
      },
      StringLiteral(path, state) {
        const { node, parentPath } = path
        if (node.value === 'ko-KR') {
          state.i18nUsed.add('locale')
          path.replaceWith(t.identifier(RUNTIME_NAMES.locale))
          return
        }
        if (!HANGUL.test(node.value) || ignored(node)) return
        if (parentPath.isTSLiteralType() || parentPath.isModuleDeclaration() || parentPath.isJSXAttribute() || parentPath.isTSEnumMember()) return
        if ((parentPath.isObjectProperty() || parentPath.isObjectMethod()) && path.key === 'key' && !parentPath.node.computed) return
        if (parentPath.isCallExpression() && /^_i18nTx?$/.test(parentPath.node.callee.name) && path.key === 0) return
        path.replaceWith(textCall(state, path, escapeBraces(node.value), []))
      },
    },
  }
}
