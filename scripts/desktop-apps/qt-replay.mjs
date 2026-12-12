// SPDX-License-Identifier: MIT
// Runs next to the pinned Qt WebAssembly runtime in the local app origin.
const width = 975
const height = 675
const settleMs = 1650
const ranges = [[-90, 90], [-135, 135], [-90, 90], [-180, 180]]
const jointNames = ranges.map((_, i) => 'Rotation ' + (i + 1))
const statuses = ['Ready', 'Collision!']
const themes = ['light', 'dark']
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(read) {
  const until = performance.now() + 8000
  for (;;) {
    const value = read()
    if (value) return value
    if (performance.now() > until) throw new Error('Robot Arm did not reach a stable pose')
    await delay(30)
  }
}

// Qt sizes its screen from the untransformed outer container. Scaling its
// inner host leaves the native widget layout independent of Desktop size.
export function prepareViewport(screen) {
  screen.dataset.replayViewport = ''
  Object.assign(screen.style, { position: 'absolute', width: width + 'px', height: height + 'px' })
  const resize = () => {
    const scale = Math.min(innerWidth / width, innerHeight / height)
    screen.style.setProperty('--robot-scale', String(scale))
    screen.style.left = Math.max(0, (innerWidth - width * scale) / 2) + 'px'
    screen.style.top = Math.max(0, (innerHeight - height * scale) / 2) + 'px'
  }
  addEventListener('resize', resize)
  resize()

  // The upstream binary exposes angles and status as accessible labels. Its
  // Material theme is only visible in the framebuffer. Keep the Qt canvas
  // readable so a single background pixel can distinguish the two themes.
  const canvasPrototype = HTMLCanvasElement.prototype
  const getContext = canvasPrototype.getContext
  const contexts = new WeakMap()
  canvasPrototype.getContext = function (type, options) {
    if (type !== 'webgl2' && type !== 'webgl') {
      return getContext.apply(this, arguments)
    }
    const context = getContext.call(this, type, { ...options, preserveDrawingBuffer: true })
    if (context) contexts.set(this, context)
    return context
  }
  return {
    context: canvas => contexts.get(canvas),
    finish() { canvasPrototype.getContext = getContext },
  }
}

function sameRest(left, right) {
  return left?.theme === right.theme && left.status === right.status &&
    left.angles.every((angle, i) => angle === right.angles[i])
}

function decode(bytes) {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const pose = value?.pose
  if (value?.version !== 2 || !themes.includes(pose?.theme) ||
      !statuses.includes(pose.status) || !Array.isArray(pose.angles) ||
      pose.angles.length !== ranges.length || !pose.angles.every((angle, i) =>
        Number.isInteger(angle) && angle >= ranges[i][0] && angle <= ranges[i][1])) {
    throw new Error('Invalid Robot Arm checkpoint')
  }
  return pose
}

function describeRest(before, after) {
  const commands = []
  if (before.theme !== after.theme) commands.push('Switch to ' + after.theme + ' mode')
  for (const [i, angle] of after.angles.entries()) {
    if (before.angles[i] !== angle) commands.push('Set ' + jointNames[i].toLowerCase() + ' to ' + angle + '°')
  }
  return {
    summary: commands.length > 1 ? commands[0] + ' and ' + (commands.length - 1) + ' more' :
      commands[0] ?? 'Keep the current pose',
    scope: 'Joint angles, collision status and Material theme',
    command: commands.length ? commands : ['Keep the current pose'],
    fallback: 'If a slider click rounds, adjust with Qt’s native arrow keys and check the final pose.',
  }
}

function commandTarget(commands, initial) {
  if (!Array.isArray(commands) || !commands.length || commands.length > ranges.length + 1) {
    throw new Error('Invalid Robot Arm command')
  }
  const angles = [...initial.angles]
  let theme = initial.theme
  for (const command of commands) {
    if (command === 'Keep the current pose') continue
    if (command === 'Switch to dark mode' || command === 'Switch to light mode') {
      theme = command === 'Switch to dark mode' ? 'dark' : 'light'
      continue
    }
    const rotation = typeof command === 'string' && /^Set rotation ([1-4]) to (-?[0-9]{1,3})°$/.exec(command)
    if (!rotation) throw new Error('Invalid Robot Arm command')
    const index = Number(rotation[1]) - 1
    const angle = Number(rotation[2])
    if (angle < ranges[index][0] || angle > ranges[index][1]) throw new Error('Invalid Robot Arm angle')
    angles[index] = angle
  }
  return { angles, theme }
}

export async function registerReplay(screen, desktop, viewport) {
  const shadow = await waitFor(() => screen.querySelector('#qt-shadow-container')?.shadowRoot)
  const canvas = await waitFor(() => [...shadow.querySelectorAll('canvas')].find(viewport.context))
  const contents = canvas.closest('.qt-window-contents')
  const accessibility = await waitFor(() => contents.querySelector('.qt-window-a11y-container'))
  const enable = await waitFor(() => accessibility.querySelector('button') || accessibility.querySelector('textarea'))
  if (enable instanceof HTMLButtonElement) enable.click()
  const gl = viewport.context(canvas)
  const framebuffer = gl.READ_FRAMEBUFFER ?? gl.FRAMEBUFFER
  const framebufferBinding = gl.READ_FRAMEBUFFER_BINDING ?? gl.FRAMEBUFFER_BINDING
  const themePixel = new Uint8Array(4)

  function readTheme() {
    if (gl.isContextLost() || gl.drawingBufferWidth < 9 || gl.drawingBufferHeight < 9) return
    const binding = gl.getParameter(framebufferBinding)
    gl.bindFramebuffer(framebuffer, null)
    try {
      themePixel.fill(0)
      gl.readPixels(8, gl.drawingBufferHeight - 9, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, themePixel)
    } finally {
      gl.bindFramebuffer(framebuffer, binding)
    }
    if (themePixel[3] === 255) {
      const brightness = themePixel[0] + themePixel[1] + themePixel[2]
      if (brightness < 300) return 'dark'
      if (brightness > 600) return 'light'
    }
  }

  function labels() {
    return Array.from(accessibility.querySelectorAll('textarea'))
  }

  function angleLabels(nodes) {
    return jointNames.map(name => {
      const index = nodes.findIndex(node => node.textContent === name)
      return index < 0 ? undefined : nodes[index + 1]
    })
  }

  function readAngles(nodes = labels()) {
    const angles = angleLabels(nodes).map(node => Number(node?.textContent))
    if (angles.every(Number.isFinite)) return angles
  }

  function readRest() {
    const nodes = labels()
    const angles = readAngles(nodes)
    const status = nodes.find(node => statuses.includes(node.textContent))?.textContent
    if (!angles || !status) return
    const theme = readTheme()
    if (theme) return { angles, status, theme }
  }

  function pointer(type, x, y, buttons) {
    const rect = canvas.getBoundingClientRect()
    const event = new PointerEvent(type, {
      bubbles: true, cancelable: true, composed: true, isPrimary: true,
      pointerId: 1, pointerType: 'mouse', button: 0, buttons,
      clientX: rect.left + x * rect.width / width,
      clientY: rect.top + y * rect.height / height,
    })
    Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y } })
    canvas.dispatchEvent(event)
  }

  function click(x, y) {
    pointer('pointerdown', x, y, 1)
    pointer('pointerup', x, y, 0)
  }

  function arrow(key) {
    for (const type of ['keydown', 'keyup']) {
      canvas.dispatchEvent(new KeyboardEvent(type, {
        bubbles: true, cancelable: true, composed: true, key, code: key,
      }))
    }
  }

  async function setAngle(index, target) {
    const nodes = labels()
    const title = nodes.find(node => node.textContent === jointNames[index])
    const value = angleLabels(nodes)[index]
    const [min, max] = ranges[index]
    // Qt's Material slider handle insets are 14 CSS pixels. Position the
    // real slider approximately, then read its integer value from Qt.
    const left = parseFloat(title?.style.left) + 14
    const right = parseFloat(value?.style.left) + parseFloat(value?.style.width) - 14
    const y = parseFloat(title?.style.top) + 29
    if (![left, right, y].every(Number.isFinite)) throw new Error('Robot Arm slider geometry is unavailable')
    click(left + (target - min) / (max - min) * (right - left), y)
    await delay(40)
    const observed = readAngles()?.[index]
    if (!Number.isInteger(observed)) throw new Error('Robot Arm slider value is unavailable')
    const difference = target - observed
    if (!difference) return
    const key = difference > 0 ? 'ArrowRight' : 'ArrowLeft'
    for (let i = 0; i < Math.abs(difference); i++) arrow(key)
    await delay(40)
    if (readAngles()?.[index] !== target) throw new Error('Robot Arm slider could not reach ' + target + '°')
  }

  async function setTheme(theme) {
    const title = labels().find(node => node.textContent === 'Dark mode')
    const x = parseFloat(title?.style.left) + parseFloat(title?.style.width) + 36
    const y = parseFloat(title?.style.top) + 8
    if (![x, y].every(Number.isFinite)) throw new Error('Robot Arm theme control is unavailable')
    click(x, y)
    await waitFor(() => readTheme() === theme)
  }

  async function apply(initial, target) {
    let inputChanged = false
    // Synthetic events target the real canvas directly and have no browser
    // pointer capture record. Preserve capture for normal physical gestures.
    contents.setPointerCapture = () => {}
    contents.releasePointerCapture = () => {}
    try {
      if (target.theme !== initial.theme) {
        await setTheme(target.theme)
        inputChanged = true
      }
      for (const [index, angle] of target.angles.entries()) {
        if (angle === initial.angles[index]) continue
        await setAngle(index, angle)
        inputChanged = true
      }
    } finally {
      delete contents.setPointerCapture
      delete contents.releasePointerCapture
    }
    if (inputChanged) await delay(settleMs)
    return waitFor(readRest)
  }

  let previous = await waitFor(readRest)
  let description = describeRest(previous, previous)
  let lastAction = 0
  let activePointer
  let timer
  let restoring = false
  let restored = false
  let edited = false

  async function stableRest() {
    if (activePointer !== undefined) throw new Error('Finish moving the Robot Arm control before checkpointing')
    const observedAction = lastAction
    if (lastAction) await delay(Math.max(0, settleMs - (performance.now() - lastAction)))
    const pose = await waitFor(readRest)
    if (activePointer !== undefined || observedAction !== lastAction) throw new Error('Robot Arm input is still changing')
    return pose
  }

  function changed() {
    edited = true
    lastAction = performance.now()
    clearTimeout(timer)
    const observedAction = lastAction
    timer = setTimeout(async () => {
      const rest = await waitFor(readRest).catch(() => undefined)
      if (rest && observedAction === lastAction && !restoring &&
          activePointer === undefined && !sameRest(rest, previous)) desktop.changed()
    }, settleMs)
  }

  addEventListener('pointerdown', event => {
    if (event.isTrusted && !restoring && event.isPrimary && event.button === 0 &&
        event.composedPath().includes(contents)) activePointer = event.pointerId
  }, { capture: true })

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    addEventListener(type, event => {
      if (!event.isTrusted || event.pointerId !== activePointer) return
      activePointer = undefined
      changed()
    }, { capture: true })
  }

  contents.addEventListener('keyup', event => {
    if (event.isTrusted && !restoring) changed()
  }, { capture: true })

  desktop.register({
    mode: 'replay',
    async save() {
      const pose = await stableRest()
      description = describeRest(previous, pose)
      previous = pose
      return new TextEncoder().encode(JSON.stringify({ version: 2, pose }))
    },
    async restore(bytes) {
      const pose = decode(bytes)
      if (edited || restored || restoring || activePointer !== undefined) throw new Error('Restore Robot Arm in a fresh window')
      restoring = true
      try {
        const initial = await waitFor(readRest)
        restored = true
        const result = await apply(initial, pose)
        if (!sameRest(result, pose)) throw new Error('Robot Arm replay changed the settled pose')
        description = describeRest(initial, pose)
        previous = result
      } finally {
        restoring = false
      }
    },
    async perform(commands) {
      if (activePointer !== undefined || restoring) throw new Error('Robot Arm input is still changing')
      restoring = true
      try {
        const initial = await waitFor(readRest)
        const target = commandTarget(commands, initial)
        const result = await apply(initial, target)
        if (!sameRest(result, { ...target, status: result.status })) {
          throw new Error('Robot Arm action changed the expected controls')
        }
        description = describeRest(initial, result)
        previous = result
      } finally {
        restoring = false
      }
    },
    async observe() {
      return JSON.stringify(await stableRest())
    },
    describe: () => description,
    label: () => description.summary,
  })
}
