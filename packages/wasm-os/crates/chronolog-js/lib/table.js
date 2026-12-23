// SPDX-License-Identifier: MIT
// console.table.
const { inspect } = load('inspect')
exports.table = (data, properties) => {
  if (data === null || typeof data !== 'object') return inspect(data) + '\n'
  const cell = v => inspect(v, { depth: 0 })
  const columns = [], rows = []
  let values = false
  const entries = data instanceof Map ? [...data] : data instanceof Set ? [...data].map((v, i) => [i, v]) : Object.entries(data)
  for (const [index, row] of entries) {
    const cells = {}
    if (row !== null && typeof row === 'object') {
      for (const key of properties ?? Object.keys(row)) {
        if (!columns.includes(key)) columns.push(key)
        if (Object.hasOwn(row, key)) cells[key] = cell(row[key])
      }
    } else { values = true; cells.__value = cell(row) }
    rows.push([String(index), cells])
  }
  const head = [data instanceof Map || data instanceof Set ? '(iteration index)' : '(index)', ...columns, ...(values ? ['Values'] : [])]
  const body = rows.map(([index, cells]) => [index, ...columns.map(c => cells[c] ?? ''), ...(values ? [cells.__value ?? ''] : [])])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(r => r[i].length)) + 2)
  const line = (a, b, c) => a + widths.map(w => '─'.repeat(w)).join(b) + c
  const row = cells => '│' + cells.map((text, i) => ' ' + text.padEnd(widths[i] - 1)).join('│') + '│'
  return [line('┌', '┬', '┐'), row(head), line('├', '┼', '┤'), ...body.map(row), line('└', '┴', '┘')].join('\n') + '\n'
}
