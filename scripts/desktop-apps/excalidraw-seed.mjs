// SPDX-License-Identifier: MIT
// Opening scene: how a shared Desktop drawing travels. Skeletons with fixed
// ids for convertToExcalidrawElements; tests and tours can address them.
const box = (id, x, y, text, backgroundColor, type = 'rectangle', width = 190, height = 76) =>
  ({ type, id, x, y, width, height, backgroundColor, fillStyle: 'solid', strokeWidth: 2, roughness: 1,
    roundness: type === 'rectangle' ? { type: 3 } : null, label: { text, fontSize: 20 } })
const arrow = (id, x, y, from, to, text, width = 120, height = 0) =>
  ({ type: 'arrow', id, x, y, width, height, points: [[0, 0], [width, height]], strokeWidth: 2,
    start: { id: from }, end: { id: to }, ...(text && { label: { text, fontSize: 16 } }) })

export const seedBackground = '#fbfaf6'
/** @type {Record<string, any>[]} Excalidraw skeleton elements: each kind has its own fields */
export const seedScene = [
  { type: 'text', id: 'title', x: 40, y: -86, text: 'One drawing, many browsers', fontSize: 28, strokeColor: '#1e1e1e' },
  { type: 'text', id: 'hint', x: 40, y: -44, fontSize: 16, strokeColor: '#495057',
    text: 'Add a shape. Each settled edit becomes a shared checkpoint.' },
  box('ada', 40, 40, "Ada's browser", '#a5d8ff'),
  box('bo', 40, 230, "Bo's browser", '#b2f2bb'),
  box('log', 390, 120, 'Chronolog log', '#ffec99', 'ellipse', 210, 110),
  box('merge', 760, 125, 'Merge by\nelement id', '#ffc9c9', 'diamond', 200, 110),
  arrow('ada-log', 236, 80, 'ada', 'log', 'signed edit', 150, 70),
  arrow('bo-log', 236, 266, 'bo', 'log', 'signed edit', 150, -70),
  arrow('log-merge', 606, 176, 'log', 'merge', 'stale write?', 150, 0),
]
