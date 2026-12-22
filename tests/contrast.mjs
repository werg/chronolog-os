import { present } from './present.mjs'
// SPDX-License-Identifier: MIT
// WCAG 2 contrast between colours written in a document's CSS, for tests that keep a Desktop app's
// theme legible in both its light and dark schemes (axe-core's color-contrast rule asks 4.5:1 for
// text). Colours are #rgb, #rrggbb or #rrggbbaa; a translucent one is composited over its backdrop.

/** [r, g, b, a] of a hex colour, each 0..1. */
export function parseColor(text) {
  const hex = String(text).trim().replace(/^#/, '')
  const full = hex.length <= 4 ? [...hex].map(c => c + c).join('') : hex
  if (!/^(?:[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(full)) throw Error('Not a hex colour: ' + text)
  const [r, g, b, a = 1] = present(full.match(/../gu)).map(pair => parseInt(pair, 16) / 255)
  return [r, g, b, a]
}

/** `color` over an opaque `backdrop`, as [r, g, b]. */
export function over(color, backdrop) {
  const [r, g, b, a] = parseColor(color), under = parseColor(backdrop)
  return [r, g, b].map((channel, i) => channel * a + under[i] * (1 - a))
}

const linear = value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
/** @type {(rgb: number[]) => number} */
const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)

/** The contrast ratio of `foreground` text on `background` (either may be translucent over `backdrop`). */
export function contrast(foreground, background, backdrop = '#ffffff') {
  const ground = over(background, backdrop)
  const [a, b] = [luminance(over(foreground, '#' + ground.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join(''))), luminance(ground)]
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/** The custom properties declared in one CSS block's text: `--name: value;` → { name: value }. */
export function declarations(block) {
  return Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/gu)].map(([, name, value]) => [name, value.trim()]))
}
