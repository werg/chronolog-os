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

function isInteracting(appState) {
  return Boolean(
    appState?.newElement
    || appState?.draggingElement
    || appState?.resizingElement
    || appState?.editingTextElement
    || appState?.editingLinearElement
    || appState?.selectionElement,
  )
}

function downloadNotices() {
  const link = document.createElement('a')
  link.download = 'Excalidraw-LICENSES.txt'
  link.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(notices)
  link.click()
}

// Register with the Desktop once the default scene font is ready, so text
// measurement is final before the first checkpoint or restore without eagerly
// decoding hundreds of unused unicode-range / fallback font faces into RAM.
async function join(api) {
  await document.fonts.ready
  const eagerFamilies = new Set(['Excalifont'])
  await Promise.allSettled(
    [...document.fonts]
      .filter(face => face.status === 'unloaded' && eagerFamilies.has(face.family.replace(/^["']|["']$/g, '')))
      .map(face => face.load()),
  )
  for (let i = 0; i < 3; i++) await frame()
  globalThis.excalidrawAPI = api
  let pendingNotify = null
  let pendingRestore = null
  const applyDoc = doc => {
    if (doc.files?.length) api.addFiles(doc.files)
    const curState = api.getAppState?.() ?? {}
    const nextAppState = {}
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
    load(doc) {
      if (isInteracting(api.getAppState?.())) {
        // Never yank an in-progress stroke or text edit out from under the user; apply as soon as they release.
        pendingRestore = doc
        return
      }
      pendingRestore = null
      applyDoc(doc)
    },
    subscribe(notify) {
      sceneListener = (elements, appState, files) => {
        const mark = [hashElementsVersion(elements), appState.viewBackgroundColor,
          appState.gridModeEnabled, Object.keys(files ?? {}).length].join('|')
        if (isInteracting(appState)) {
          pendingNotify = mark
          return
        }
        if (pendingRestore) {
          const doc = pendingRestore
          pendingRestore = null
          // Preserve any element created/edited locally during the gesture while applying remote state.
          const localIds = new Set(doc.elements.map(e => e.id))
          const extra = elements.filter(e => e && !e.isDeleted && !localIds.has(e.id))
          applyDoc(extra.length ? { ...doc, elements: [...doc.elements, ...extra] } : doc)
          pendingNotify = null
          if (extra.length) notify([hashElementsVersion([...doc.elements, ...extra]), appState.viewBackgroundColor,
            appState.gridModeEnabled, Object.keys(files ?? {}).length].join('|'))
          return
        }
        pendingNotify = null
        notify(mark)
      }
      // Flush deferred gesture notification if pointerup happens without another onChange tick.
      window.addEventListener('pointerup', () => {
        queueMicrotask(() => {
          if (pendingNotify !== null && !isInteracting(api.getAppState?.())) {
            const mark = pendingNotify
            pendingNotify = null
            notify(mark)
          }
        })
      }, { passive: true })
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
    autoFocus: false,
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
