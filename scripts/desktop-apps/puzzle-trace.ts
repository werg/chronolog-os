// SPDX-License-Identifier: MIT
// Serialized into the upstream frontend. Native save and text-format readers
// supply the state. This adapter does not implement puzzle move rules.
export interface PuzzleTraceOptions {
  name: string
  ready: () => boolean
  read: (fifteen: boolean) => { save: string, text: string }
  click: (x: number, y: number, button: number, width?: number, height?: number) => void
  menu: (action: string) => void
  key: (key: string, location: number, shift: boolean, ctrl: boolean) => void
}
interface PuzzleBoard {
  width: number
  height: number
  tiles: number[]
}
interface PuzzlePosition {
  canonical: string
  board: PuzzleBoard | null
  statepos: number
}
type PuzzleHint =
  | { kind: 'menu', action: 'new' | 'restart' | 'undo' | 'redo' | 'solve' }
  | { kind: 'settings', summary: string, command: string }
  | { kind: 'key', key: string, location: number, shift: boolean, ctrl: boolean }
  | { kind: 'pointer', x: number, y: number, button: number, drag: boolean }
  | { kind: 'move' }

// The builder ships this function into each puzzle as its own source text, so it may use
// nothing declared outside itself.
export function puzzleTrace({ name, ready, read, click, menu, key }: PuzzleTraceOptions) {
  const menus = {
    new: 'Start a new game', restart: 'Restart the game', undo: 'Undo the last move',
    redo: 'Redo the next move', solve: 'Solve the puzzle',
  }
  const pointers = ['left', 'middle', 'right']
  const fifteen = name === 'Fifteen'
  const scope = name + ' board'
  const boardActions: Record<string, string> = {
    'Black Box': 'Probe the black box', Bridges: 'Adjust the bridges', Cube: 'Roll the cube',
    Dominosa: 'Change a domino placement', Fifteen: 'Slide a tile', Filling: 'Mark a region',
    Flip: 'Flip a group of tiles', Flood: 'Flood the board', Galaxies: 'Edit a galaxy boundary',
    Guess: 'Edit the guess', Inertia: 'Move across the board', Keen: 'Edit a square',
    'Light Up': 'Edit a light or mark', Loopy: 'Edit a loop edge', Magnets: 'Edit a magnet placement',
    Map: 'Edit a region colour', Mines: 'Open or mark a square', Mosaic: 'Mark a mosaic square',
    Net: 'Rotate or lock a tile', Netslide: 'Slide a row or column', Palisade: 'Edit a region boundary',
    Pattern: 'Mark a pattern cell', Pearl: 'Edit a loop edge', Pegs: 'Move a peg', Range: 'Mark a square',
    Rectangles: 'Edit a rectangle', 'Same Game': 'Select or clear a block group', Signpost: 'Change a square connection',
    Singles: 'Mark a number', Sixteen: 'Slide a row or column', Slant: 'Edit a diagonal',
    Solo: 'Edit a square', Tents: 'Mark a tent or grass square', Towers: 'Edit a tower height',
    Tracks: 'Edit a track', Twiddle: 'Rotate a group of tiles', Undead: 'Edit a monster placement',
    Unequal: 'Edit a number', Unruly: 'Mark a colour', Untangle: 'Move a vertex',
  }
  const boardAction = boardActions[name] ?? `Play ${name}`
  let current!: PuzzlePosition, heard = ''
  let description: { summary: string, scope: string, command: string | (string | number | boolean)[] } = { summary: 'Open ' + name, scope, command: 'open' }

  function board(save: string, text: string): PuzzleBoard | null {
    if (!fifteen || !text) return null
    const shape = /^CPARAMS *:\d+:(\d+)x(\d+)$/m.exec(save)
    if (!shape) return null
    const width = Number(shape[1]), height = Number(shape[2])
    const rows = text.slice(0, -1).split('\n')
    const step = ((rows[0]?.length ?? 0) + 1) / width
    if (!Number.isInteger(step) || rows.length !== height) return null
    const tiles = rows.flatMap(row => Array.from({ length: width }, (_, index) =>
      Number(row.slice(index * step, (index + 1) * step).trim())))
    if (new Set(tiles).size !== width * height || !tiles.includes(0)) return null
    return { width, height, tiles }
  }

  function position() {
    const { save, text } = read(fifteen)
    return {
      canonical: save.replace(/^(TIME|UI) *:.*\n/gm, ''), board: board(save, text),
      statepos: Number(/^STATEPOS:\d+:(\d+)$/m.exec(save)?.[1]),
    }
  }

  function slide(previous: PuzzleBoard | null, next: PuzzleBoard | null, move: string) {
    if (!previous || !next || previous.width !== next.width || previous.height !== next.height) return null
    const target = /^M(\d+),(\d+)$/.exec(move)
    if (!target) return null
    const { width, tiles } = previous
    const from = next.tiles.indexOf(0)
    if (from !== Number(target[1]) + Number(target[2]) * width) return null
    const to = tiles.indexOf(0)
    const dx = to % width - from % width
    const dy = Math.floor(to / width) - Math.floor(from / width)
    if ((dx === 0) === (dy === 0)) return null
    const steps = Math.abs(dx || dy)
    const direction = dx ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up')
    const tileNum = tiles[from]
    if (tileNum === undefined) return null
    return {
      summary: 'Slide ' + (steps === 1 ? tileNum : steps + ' tiles') + ' ' + direction,
      command: ['slide', tileNum],
    }
  }

  function describeChange(hint: PuzzleHint, previous: PuzzlePosition, next: PuzzlePosition) {
    if (hint.kind === 'menu') return { summary: menus[hint.action], command: ['menu', hint.action] }
    if (hint.kind === 'settings') return { summary: hint.summary, command: hint.command }
    const transition = [...next.canonical.matchAll(/^(MOVE|SOLVE|RESTART) *:\d+:(.*)$/gm)][next.statepos - 2]
    if (hint.kind === 'key') {
      const command = ['key', hint.key, hint.location, hint.shift, hint.ctrl]
      if (next.statepos < previous.statepos) return { summary: menus.undo, command }
      // Exactly the same native move list and a later cursor is a redo.
      const cursor = /^STATEPOS:\d+:\d+$/m
      if (next.statepos > previous.statepos && next.canonical.replace(cursor, '') === previous.canonical.replace(cursor, '')) {
        return { summary: menus.redo, command }
      }
      const boardID = /^(DESC|SEED|HEXSEED) *:.*$/gm
      if (next.statepos === 1 && String(next.canonical.match(boardID)) !== String(previous.canonical.match(boardID))) {
        return { summary: menus.new, command }
      }
      if (transition?.[1] === 'SOLVE') return { summary: menus.solve, command }
    }
    const tile = transition?.[1] === 'MOVE' && transition[2] !== undefined && slide(previous.board, next.board, transition[2])
    if (tile) return tile
    if (hint.kind === 'key') {
      const modifiers = (hint.ctrl ? 'Ctrl+' : '') + (hint.shift ? 'Shift+' : '')
      return { summary: 'Play ' + modifiers + (hint.key === ' ' ? 'Space' : hint.key),
        command: ['key', hint.key, hint.location, hint.shift, hint.ctrl] }
    }
    if (hint.kind === 'pointer') {
      const input = pointers[hint.button] ?? 'left'
      if (hint.drag) return { summary: boardAction + ' by dragging', command: 'drag' }
      return { summary: boardAction + (input === 'left' ? '' : ' (' + input + ' click)'),
        command: ['click', hint.x, hint.y, hint.button] }
    }
    return { summary: 'Update ' + name + ' position', command: 'move' }
  }

  return {
    reset(restored = false) {
      current = position()
      if (restored) description = { summary: 'Restore ' + name + ' checkpoint', scope, command: 'restore' }
    },
    commit(hint: PuzzleHint) {
      const next = position()
      if (current.canonical === next.canonical && hint.kind !== 'settings') return false
      description = { ...describeChange(hint, current, next), scope }
      current = next
      return true
    },
    observe() {
      if (!ready()) throw new Error('Finish the current puzzle interaction before observing')
      return current.canonical
    },
    describe() {
      return description
    },
    // For screen readers, once per committed change: what changed, unless it only names the key
    // pressed, and the status bar when its words change (a count, "COMPLETED!"). `hear` sets the
    // status already on screen (after opening or restoring) so it is not read as news.
    hear(status: unknown) { heard = String(status ?? '').trim() },
    spoken(status: unknown) {
      const words: string[] = []
      const keyOnly = Array.isArray(description.command) && description.command[0] === 'key' && description.summary.startsWith('Play ')
      if (!keyOnly) words.push(description.summary)
      const now = String(status ?? '').trim()
      if (now && now !== heard) words.push(now)
      heard = now
      return words.join('. ')
    },
    perform(command: unknown) {
      if (!ready()) throw new Error('Finish the current puzzle interaction before playing')
      if (!Array.isArray(command)) throw new Error('This puzzle command cannot be replayed')
      const [kind, value, arg2, arg3, arg4] = command
      if (kind === 'slide' && fifteen && command.length === 2 && Number.isSafeInteger(value) && value > 0) {
        if (!current.board) throw new Error('The board is unavailable')
        const { width, height, tiles } = current.board
        const tile = tiles.indexOf(value), gap = tiles.indexOf(0)
        if (tile < 0 || (tile % width !== gap % width && Math.floor(tile / width) !== Math.floor(gap / width))) {
          throw new Error('That tile cannot slide into the gap')
        }
        click(tile % width, Math.floor(tile / width), 0, width, height)
        return
      }
      if (kind === 'menu' && command.length === 2 && Object.hasOwn(menus, value)) { menu(value); return }
      if (kind === 'click' && command.length === 4 && Number.isSafeInteger(value) && Number.isSafeInteger(arg2) &&
        Math.abs(value) <= 8192 && Math.abs(arg2) <= 8192 &&
        Number.isSafeInteger(arg3) && arg3 >= 0 && arg3 < 3) { click(value, arg2, arg3); return }
      if (kind === 'key' && command.length === 5 && typeof value === 'string' && value.length <= 24 &&
        Number.isSafeInteger(arg2) && arg2 >= 0 && arg2 <= 3 && typeof arg3 === 'boolean' && typeof arg4 === 'boolean') {
        key(value, arg2, arg3, arg4)
        return
      }
      throw new Error('Unrecognized puzzle command')
    },
  }
}
