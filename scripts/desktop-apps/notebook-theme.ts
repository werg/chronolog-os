// SPDX-License-Identifier: MIT
// The Notebook's code colours. CodeMirror's default highlight style is made for a light page: its
// purples and blues are dark-on-dark in the dark scheme, and several are under 4.5:1 on the light
// editor too (axe-core's color-contrast, WCAG 1.4.3, flagged 92 tokens). Each role here has a light
// and a dark colour, each at least 4.5:1 on both editor backgrounds (--panel and --bg), written as CSS variables the highlight style paints with.

/** role: [light, dark] */
export const SYNTAX = {
  keyword: ['#7a4fb3', '#c4b5fd'],
  atom: ['#8a4b00', '#f0a868'],
  literal: ['#1d6f4b', '#6ed39f'],
  string: ['#b3261e', '#f28b82'],
  escape: ['#8a5a00', '#e3b45a'],
  definition: ['#1f5fbf', '#8ab4f8'],
  local: ['#5a3fb0', '#b9a8ff'],
  type: ['#0b6b63', '#5fd4c4'],
  className: ['#0a6577', '#6fd0e6'],
  macro: ['#2b5f9e', '#8fb8f0'],
  property: ['#2b5f9e', '#8fb8f0'],
  comment: ['#5d6870', '#97a3ab'],
  invalid: ['#b3261e', '#f28b82'],
  meta: ['#5d6870', '#97a3ab'],
  link: ['#1f5fbf', '#8ab4f8'],
}

/** The Lezer highlight tags each role paints: CodeMirror's default style's grouping, with its own colours. */
export const SYNTAX_TAGS = {
  keyword: ['keyword'],
  atom: ['atom', 'bool', 'url', 'contentSeparator', 'labelName'],
  literal: ['literal', 'inserted'],
  string: ['string', 'deleted'],
  escape: ['regexp', 'escape', 'special(string)'],
  definition: ['definition(variableName)'],
  local: ['local(variableName)'],
  type: ['typeName', 'namespace'],
  className: ['className'],
  macro: ['special(variableName)', 'macroName'],
  property: ['definition(propertyName)'],
  comment: ['comment'],
  invalid: ['invalid'],
  meta: ['meta'],
}

/** `--syn-keyword:light-dark(#7a4fb3,#c4b5fd);…` for the page's :root. */
export const syntaxVariables = () => Object.entries(SYNTAX).map(([role, [light, dark]]) => `--syn-${role}:light-dark(${light},${dark})`).join(';')

/**
 * The style specs for `HighlightStyle.define`, from Lezer's `tags` (@lezer/highlight): every colour is a
 * --syn-* variable, so the editor follows the page's scheme. `special(string)` and the like are tag modifiers.
 */
export function highlightSpecs(tags: Record<string, unknown>) {
  const tag = (name: string) => {
    const modified = /^(\w+)\((\w+)\)$/u.exec(name)
    const found = modified?.[1] && modified[2] ? (tags[modified[1]] as ((t: unknown) => unknown) | undefined)?.(tags[modified[2]]) : tags[name]
    if (!found) throw Error('Unknown highlight tag ' + name)
    return found
  }
  return [
    ...Object.entries(SYNTAX_TAGS).map(([role, names]) => ({ tag: names.map(tag), color: `var(--syn-${role})` })),
    { tag: tag('link'), textDecoration: 'underline', color: 'var(--syn-link)' },
    { tag: tag('heading'), textDecoration: 'underline', fontWeight: 'bold' },
    { tag: tag('emphasis'), fontStyle: 'italic' },
    { tag: tag('strong'), fontWeight: 'bold' },
    { tag: tag('strikethrough'), textDecoration: 'line-through' },
  ]
}
