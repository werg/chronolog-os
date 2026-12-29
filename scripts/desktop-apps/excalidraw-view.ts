// SPDX-License-Identifier: MIT
// Excalidraw inside a Desktop window. The format lens turns its scene into
// canonical checkpoints: history labels, keyed merge and conflict review come
// from the page; this file only connects Excalidraw's public API.
import { createElement as h, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  CaptureUpdateAction, Excalidraw, MainMenu, convertToExcalidrawElements, hashElementsVersion, restoreElements,
} from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import { connectLens } from 'chronolog-format-lens'
import { excalidrawLens } from 'chronolog-excalidraw-lens'
import { gestureGate, keepPressThroughFocus } from './excalidraw-gesture.ts'
import type { ExcalidrawInteractionState, GestureGate } from './excalidraw-gesture.ts'
import { seedBackground, seedScene } from './excalidraw-seed.ts'

interface ExcalidrawApi {
  addFiles: (files: unknown[]) => void
  getAppState: () => ExcalidrawInteractionState
  getSceneElements: () => readonly unknown[]
  getFiles: () => Record<string, unknown>
  updateScene: (scene: Record<string, unknown>) => void
}
interface ExcalidrawDoc {
  files?: unknown[]
  appState?: { viewBackgroundColor?: unknown, gridModeEnabled?: unknown }
  elements: readonly unknown[]
}
type ExcalidrawGlobal = typeof globalThis & {
  chronologExcalidrawNotices?: string
  excalidrawAPI?: ExcalidrawApi
}

const notices = (globalThis as ExcalidrawGlobal).chronologExcalidrawNotices ?? ''
const desktopTheme = () => document.documentElement.dataset.desktopTheme === 'dark' ? 'dark' : 'light'
// A painted frame, or 100 ms: a window behind another one never paints, and must still open
const frame: () => Promise<void> = () => new Promise(resolve => { requestAnimationFrame(() => resolve()); setTimeout(resolve, 100) })
let sceneListener: (elements: readonly unknown[], appState: ExcalidrawInteractionState, files?: unknown) => void = () => {}

function downloadNotices() {
  const link = document.createElement('a')
  link.download = 'Excalidraw-LICENSES.txt'
  link.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(notices)
  link.click()
}

// Register with the Desktop once the default scene font is ready, so text
// measurement is final before the first checkpoint or restore without eagerly
// decoding hundreds of unused unicode-range / fallback font faces into RAM.
async function join(api: ExcalidrawApi, signal: AbortSignal) {
  await document.fonts.ready
  const eagerFamilies = new Set(['Excalifont'])
  await Promise.allSettled(
    [...document.fonts]
      .filter(face => face.status === 'unloaded' && eagerFamilies.has(face.family.replace(/^["']|["']$/g, '')))
      .map(face => face.load()),
  )
  for (let i = 0; i < 3; i++) await frame()
  if (signal.aborted) return
  // The starting drawing's text was measured before its font was there, so its lines are cut off
  api.updateScene({
    elements: restoreElements(api.getSceneElements() as Parameters<typeof restoreElements>[0], null, { refreshDimensions: true, repairBindings: true }),
    captureUpdate: CaptureUpdateAction.NEVER,
  })
  ;(globalThis as ExcalidrawGlobal).excalidrawAPI = api
  let gate: GestureGate
  const applyDoc = (doc: ExcalidrawDoc) => {
    if (doc.files?.length) api.addFiles(doc.files)
    const curState = api.getAppState?.() ?? {}
    const nextAppState: { viewBackgroundColor?: unknown, gridModeEnabled?: unknown } = {}
    if (doc.appState?.viewBackgroundColor !== undefined && doc.appState.viewBackgroundColor !== curState.viewBackgroundColor) {
      nextAppState.viewBackgroundColor = doc.appState.viewBackgroundColor
    }
    if (doc.appState?.gridModeEnabled !== undefined && doc.appState.gridModeEnabled !== curState.gridModeEnabled) {
      nextAppState.gridModeEnabled = doc.appState.gridModeEnabled
    }
    api.updateScene({
      elements: doc.elements,
      ...(Object.keys(nextAppState).length ? { appState: nextAppState } : {}),
      captureUpdate: CaptureUpdateAction.NEVER,
    })
  }
  connectLens(excalidrawLens, {
    serialize: () => ({ elements: api.getSceneElements(), appState: api.getAppState(), files: api.getFiles() }),
    load: applyDoc,
    waitForGesture: (progress?: () => void) => gate.waitForGesture(api.getAppState(), progress),
    subscribe(notify: (key: string) => void) {
      gate = gestureGate(() => {
        const state = api.getAppState()
        notify([hashElementsVersion(api.getSceneElements() as Parameters<typeof hashElementsVersion>[0]), state.viewBackgroundColor,
          state.gridModeEnabled, Object.keys(api.getFiles()).length].join('|'))
      })
      sceneListener = (_elements, state) => gate.change(state)
      const release = () => queueMicrotask(() => gate.release(api.getAppState()))
      window.addEventListener('pointerup', release, { passive: true, signal })
      window.addEventListener('pointercancel', release, { passive: true, signal })
    },
  })
}

function App() {
  const [api, setApi] = useState<ExcalidrawApi | null>(null)
  const [theme, setTheme] = useState(desktopTheme)
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(desktopTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-desktop-theme'] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    void join(api, controller.signal)
    return () => controller.abort()
  }, [api])
  return h(Excalidraw, {
    excalidrawAPI: setApi,
    theme,
    langCode: 'en',
    name: 'Excalidraw',
    autoFocus: false,
    aiEnabled: false,
    // No embeds, link previews or library downloads: the window is offline.
    validateEmbeddable: () => false,
    onLinkOpen: (_element: unknown, event: Event) => event.preventDefault(),
    UIOptions: { canvasActions: { toggleTheme: false, saveToActiveFile: false }, tools: { image: true } },
    initialData: {
      elements: convertToExcalidrawElements(seedScene, { regenerateIds: false }),
      appState: { viewBackgroundColor: seedBackground },
      scrollToContent: true,
    },
    onChange: (elements: readonly unknown[], appState: ExcalidrawInteractionState, files: unknown) => sceneListener(elements, appState, files),
  }, h(MainMenu, null,
    MainMenu.DefaultItems.LoadScene && h(MainMenu.DefaultItems.LoadScene),
    MainMenu.DefaultItems.Export && h(MainMenu.DefaultItems.Export),
    MainMenu.DefaultItems.SaveAsImage && h(MainMenu.DefaultItems.SaveAsImage),
    MainMenu.DefaultItems.ClearCanvas && h(MainMenu.DefaultItems.ClearCanvas),
    h(MainMenu.Separator),
    h(MainMenu.Item, { onSelect: downloadNotices }, 'Licenses and source'),
    h(MainMenu.Separator),
    MainMenu.DefaultItems.ChangeCanvasBackground && h(MainMenu.DefaultItems.ChangeCanvasBackground),
  ))
}

keepPressThroughFocus(window, () => document.hasFocus())
createRoot((document.getElementById('root') as HTMLElement)).render(h(App))
