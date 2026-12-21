// SPDX-License-Identifier: GPL-2.0-or-later
// Appended to the pinned, self-contained Emscripten module by the engine build,
// after emport's emscriptenCapture and the doomWasm build constants.
export const width = 320
export const height = 200
export const ticRate = 35

function validInteger(value, minimum, maximum, field) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${field} must be an integer from ${minimum} through ${maximum}`)
  }
  return value
}

function checkFreedoom(wad, map) {
  if (!(wad instanceof Uint8Array) || wad.length < 12 || String.fromCharCode(...wad.subarray(0, 4)) !== 'IWAD') {
    throw new Error('Expected the Freedoom Phase 2 IWAD')
  }
  const header = new DataView(wad.buffer, wad.byteOffset, wad.byteLength)
  const count = header.getUint32(4, true)
  const directory = header.getUint32(8, true)
  if (directory < 12 || directory + count * 16 > wad.length) throw new Error('Invalid WAD directory')
  let freedoom = false, level = false
  const requested = 'MAP' + String(map).padStart(2, '0')
  for (let i = 0; i < count; i++) {
    const offset = directory + i * 16
    const name = String.fromCharCode(...wad.subarray(offset + 8, offset + 16)).replace(/\0.*$/, '')
    if (header.getUint32(offset, true) + header.getUint32(offset + 4, true) > wad.length) {
      throw new Error('Invalid WAD lump bounds')
    }
    if (name === 'FREEDOOM') freedoom = true
    if (name === requested) level = true
  }
  if (!freedoom || !level) throw new Error(`The Freedoom WAD must contain ${requested}`)
}

function command(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Expected a player input')
  const forward = validInteger(input.forward ?? 0, -50, 50, 'forward')
  const side = validInteger(input.side ?? 0, -40, 40, 'side')
  const turn = validInteger(input.turn ?? 0, -32768, 32767, 'turn')
  const weapon = validInteger(input.weapon ?? 0, 0, 8, 'weapon')
  if ([input.fire, input.use].some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new TypeError('fire and use must be booleans')
  }
  let buttons = (input.fire ? 1 : 0) | (input.use ? 2 : 0)
  if (weapon) buttons |= 4 | ((weapon - 1) << 3)
  return [forward, side, turn, buttons]
}

// seats marines (2 to 4) play co-op from the map's player starts. seat picks
// whose view frame() shows; the simulation is the same for every seat.
/**
 * @typedef {object} CreateEngineOptions
 * @property {any} [wad]
 * @property {number} [seat]
 * @property {number} [seats]
 * @property {number} [episode]
 * @property {number} [map]
 * @property {number} [skill]
 */
export async function createEngine(/** @type {CreateEngineOptions} */ { wad, seat = 0, seats = 2, episode = 1, map = 1, skill = 2 } = {}) {
  validInteger(seats, 2, 4, 'seats')
  validInteger(seat, 0, seats - 1, 'seat')
  validInteger(episode, 1, 1, 'episode')
  validInteger(map, 1, 32, 'map')
  validInteger(skill, 1, 5, 'skill')
  if (wad instanceof ArrayBuffer) wad = new Uint8Array(wad)
  checkFreedoom(wad, map)
  const wadDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', wad)),
    byte => byte.toString(16).padStart(2, '0')).join('')
  // Each tic is one capture frame. The engine reads no clock, randomness or
  // input device, so the capture only owns memory, globals and the WAD file.
  const capture = emscriptenCapture({ ...doomWasm, frameMs: 1000 / ticRate, record: false })
  const runtime = await capture.start(createDoomModule, { print() {}, printErr() {} })
  capture.input('/freedoom2.wad', wad, wadDigest)
  if (!runtime._chronolog_start(episode, map, skill, seat, seats)) throw new Error(`The map is missing one of its ${seats} cooperative starts`)
  let tic = 0
  function player(seatNumber) {
    const offset = runtime._chronolog_player(seatNumber) / 4
    const [x, y, z, angle, health, armor, weapon, ammo, alive, kills] = runtime.HEAP32.subarray(offset, offset + 10)
    return { x: x / 65536, y: y / 65536, z: z / 65536, angle: angle >>> 0, health, armor, weapon, ammo, alive: !!alive, kills }
  }
  // Sound names by the engine's sfx index, read once each from its table (S_sfx)
  const soundNames = new Map()
  function soundName(index) {
    if (!soundNames.has(index)) {
      let at = runtime._chronolog_sound_name(index), name = ''
      while (runtime.HEAPU8[at] && name.length < 8) name += String.fromCharCode(runtime.HEAPU8[at++])
      soundNames.set(index, name)
    }
    return soundNames.get(index)
  }
  return {
    get tic() { return tic },
    width, height, ticRate,
    tick(/** @type {{ inputs?: any, render?: boolean }} */ { inputs, render = true } = {}) {
      if (!Array.isArray(inputs) || inputs.length !== seats) throw new TypeError(`Each tic needs ${seats} inputs`)
      const commands = Array.from({ length: 4 }, (_, i) => i < seats ? command(inputs[i]) : [0, 0, 0, 0]).flat()
      tic = capture.frame([], () => runtime._chronolog_tick(...commands, render ? seat : -1))
      return tic
    },
    // The whole engine between tics: linear memory, globals and open WAD
    // descriptor. The WAD itself is referenced by its SHA-256 digest.
    save() { return capture.save({ tic, seats }) },
    // Restores a save from any seat with the same WAD. The frame shows the
    // saved view until the next rendered tic.
    restore(bytes) {
      tic = capture.restore(bytes, app => {
        if (!Number.isSafeInteger(app?.tic) || app.tic < 0) throw new Error('Invalid Freedoom checkpoint tic')
        if (app.seats !== seats) throw new Error(`The checkpoint has ${app.seats} seats, this engine ${seats}`)
      }).tic
      return tic
    },
    frame() {
      const offset = runtime._chronolog_frame()
      const view = runtime.HEAPU8.subarray(offset, offset + width * height * 4)
      return { width, height, rgba: new Uint8ClampedArray(view) }
    },
    stateDigest() {
      return BigInt.asUintN(64, runtime._chronolog_digest()).toString(16).padStart(16, '0')
    },
    get seats() { return seats },
    // The sounds the last tic started, for the page to play: { name } (the WAD lump is "DS" +
    // name) and, for a sound with a place in the map, its x and y. Output only: not state.
    sounds() {
      const offset = runtime._chronolog_sounds() / 4
      const count = Math.min(runtime.HEAP32[offset], 16), out = []
      for (let i = 0; i < count; i++) {
        const [sfx, placed, x, y] = runtime.HEAP32.subarray(offset + 1 + i * 4, offset + 5 + i * 4)
        const name = soundName(sfx)
        if (name) out.push(placed ? { name, x: x / 65536, y: y / 65536 } : { name })
      }
      return out
    },
    players() { return Array.from({ length: seats }, (_, i) => player(i)) },
  }
}
