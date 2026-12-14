// SPDX-License-Identifier: MIT
// Excalidraw inside a Desktop window. The format lens turns its scene into
// canonical checkpoints: history labels, keyed merge and conflict review come
// from the page; this file only connects Excalidraw's public API.
import { createElement as h, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  CaptureUpdateAction, Excalidraw, MainMenu, convertToExcalidrawElements, hashElementsVersion,
} from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import { connectLens } from 'chronolog-format-lens'
import { excalidrawLens } from 'chronolog-excalidraw-lens'
import { seedBackground, seedScene } from './excalidraw-seed.mjs'

const notices = globalThis.chronologExcalidrawNotices ?? ''
const desktopTheme = () => document.documentElement.dataset.desktopTheme === 'dark' ? 'dark' : 'light'
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()))
let sceneListener = () => {}

function downloadNotices() {
  const link = document.createElement('a')
  link.download = 'Excalidraw-LICENSES.txt'
  link.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(notices)
  link.click()
}

// Register with the Desktop once the embedded fonts are in, so text
// measurement is final before the first checkpoint or restore.
async function join(api) {
  await document.fonts.ready
  await Promise.allSettled([...document.fonts].filter(face => face.status === 'unloaded').map(face => face.load()))
  for (let i = 0; i < 3; i++) await frame()
  globalThis.excalidrawAPI = api
  connectLens(excalidrawLens, {
    serialize: () => ({ elements: api.getSceneElements(), appState: api.getAppState(), files: api.getFiles() }),
    load(doc) {
      if (doc.files.length) api.addFiles(doc.files)
      api.updateScene({ elements: doc.elements, appState: doc.appState, captureUpdate: CaptureUpdateAction.NEVER })
    },
    subscribe(notify) {
      sceneListener = (elements, appState, files) => notify([hashElementsVersion(elements), appState.viewBackgroundColor,
        appState.gridModeEnabled, Object.keys(files ?? {}).length].join('|'))
    },
  })
}

function App() {
  const [api, setApi] = useState(null)
  const [theme, setTheme] = useState(desktopTheme)
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(desktopTheme()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-desktop-theme'] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => { if (api) void join(api) }, [api])
  return h(Excalidraw, {
    excalidrawAPI: setApi,
    theme,
    langCode: 'en',
    name: 'Excalidraw',
    autoFocus: true,
    aiEnabled: false,
    // No embeds, link previews or library downloads: the window is offline.
    validateEmbeddable: () => false,
    onLinkOpen: (_element, event) => event.preventDefault(),
    UIOptions: { canvasActions: { toggleTheme: false, saveToActiveFile: false }, tools: { image: true } },
    initialData: {
      elements: convertToExcalidrawElements(seedScene, { regenerateIds: false }),
      appState: { viewBackgroundColor: seedBackground },
      scrollToContent: true,
    },
    onChange: (elements, appState, files) => sceneListener(elements, appState, files),
  }, h(MainMenu, null,
    h(MainMenu.DefaultItems.LoadScene),
    h(MainMenu.DefaultItems.Export),
    h(MainMenu.DefaultItems.SaveAsImage),
    h(MainMenu.DefaultItems.ClearCanvas),
    h(MainMenu.Separator),
    h(MainMenu.Item, { onSelect: downloadNotices }, 'Licenses and source'),
    h(MainMenu.Separator),
    h(MainMenu.DefaultItems.ChangeCanvasBackground),
  ))
}

createRoot(document.getElementById('root')).render(h(App))
