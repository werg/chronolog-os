// SPDX-License-Identifier: MIT
// Serialized into the app's document head. A theme change is presentation only.
export function installAppTheme(id) {
  if (!['qt', 'art', 'cad', 'nethack'].includes(id)) return
  const root = document.documentElement
  const style = document.createElement('style')
  style.id = 'chronolog-desktop-app-theme'
  if (document.getElementById(style.id)) return
  document.head.append(style)

  const palettes = {
    light: {
      page: '#edf2f7', surface: '#ffffff', panel: '#e5edf5', line: '#bdccda',
      text: '#193047', muted: '#4c6176', accent: '#245ba4', active: '#d8e6f8',
    },
    dark: {
      page: '#111923', surface: '#1a2635', panel: '#243347', line: '#455971',
      text: '#edf3fa', muted: '#b7c8da', accent: '#a9cefc', active: '#304969',
    },
  }

  const styles = {
    qt: `
      body, #loading { background: var(--app-page); color: var(--app-text); }
      .credits, .desktop-qt-theme {
        background: var(--app-surface);
        color: var(--app-accent);
        border: 1px solid var(--app-line);
      }
      .desktop-qt-theme {
        position: absolute;
        left: .6rem;
        bottom: .6rem;
        margin: 0;
        padding: .2rem .55rem;
        border-radius: .2rem;
        font-size: .75rem;
        pointer-events: none;
      }
    `,
    art: `
      body { background: var(--app-page); color: var(--app-text); }
      .fake-piskelapp-header { background: var(--app-surface); color: var(--app-text); }
      #loading-mask { background: var(--app-page) !important; color: var(--app-text) !important; }
      :is(.drawer-content, #dialog-container, .toolbox-container) {
        background: var(--app-surface);
        color: var(--app-text);
        border-color: var(--app-line);
      }
      :is(.toolbox-title, #animated-preview-container, .layer-item:hover) {
        background: var(--app-panel);
        color: var(--app-text);
      }
      :is(.settings-section, .layers-toggle-preview:hover, .preview-toggle-onion-skin:hover) {
        color: var(--app-text);
      }
      :is(.settings-title, .cursor-coordinates) { color: var(--app-accent); }
      :is(.display-fps, .palettes-list-no-colors, .layers-toggle-preview, .preview-toggle-onion-skin) {
        color: var(--app-muted);
      }
      :is(.layers-toggle-preview-enabled, .preview-toggle-onion-skin-enabled) {
        color: var(--app-accent);
      }
      .current-layer-item, .current-layer-item:hover {
        background: var(--app-active);
        color: var(--app-text);
      }
      .layer-item { border-color: var(--app-line); }
      :is(.toolbox-buttons, .palettes-list-container .toolbox-buttons) { background: var(--app-panel); }
      .palettes-list-select, .palettes-list-select:is(:hover, :focus) {
        background: var(--app-surface);
        color: var(--app-text);
      }
      .tool-icon, .toolbox-buttons .button:not(:disabled), .add-frame-action {
        background-color: #3a4b60;
        color: #f3f7ff;
      }
      :is(.tool-icon.selected, .tool-icon:hover, .tool-icon.has-expanded-drawer) {
        background-color: #536884;
      }
      .textfield {
        background: var(--app-panel);
        border-color: var(--app-line);
        color: var(--app-text);
      }
      dialog[aria-labelledby="desktop-dialog-message"] {
        background: var(--app-surface) !important;
        color: var(--app-text) !important;
        border-color: var(--app-line) !important;
      }
    `,
    cad: `
      body { background: var(--app-page); color: var(--app-text); }
      & {
        --surface-ground: var(--app-page);
        --surface-section: var(--app-page);
        --surface-card: var(--app-surface);
        --surface-overlay: var(--app-surface);
        --surface-border: var(--app-line);
        --surface-hover: var(--app-active);
        --text-color: var(--app-text);
        --text-color-secondary: var(--app-muted);
      }
      :is(.p-tabmenu .p-tabmenu-nav, .p-tabmenu .p-menuitem-link, .p-dialog .p-dialog-header,
        .p-dialog .p-dialog-content, .p-dialog .p-dialog-footer, .p-overlaypanel, .p-dropdown-panel,
        .p-menu, .p-tieredmenu, .p-fieldset, .p-panel .p-panel-content, .p-toolbar) {
        background: var(--app-surface);
        color: var(--app-text);
        border-color: var(--app-line);
      }
      :is(.p-fieldset .p-fieldset-legend, .p-panel .p-panel-header) {
        background: var(--app-panel) !important;
        color: var(--app-text);
        border-color: var(--app-line);
      }
      :is(.p-tabmenu .p-highlight .p-menuitem-link, .p-menuitem-content:hover,
        .p-dropdown-panel .p-dropdown-item:hover, .p-dropdown-panel .p-dropdown-item.p-highlight) {
        background: var(--app-active);
        color: var(--app-text);
      }
      :is(.p-menuitem-text, .p-menuitem-icon, .p-dropdown-label, .p-dialog-title) {
        color: var(--app-text);
      }
      :is(.p-inputtext, .p-dropdown, .p-selectbutton .p-button, .p-togglebutton.p-button) {
        background: var(--app-panel);
        color: var(--app-text);
        border-color: var(--app-line);
      }
      .p-button:is(.p-button-text, .p-button-link) { color: var(--app-accent); }
      .p-button:is(.p-button-text, .p-button-link):hover { background-color: var(--app-active); }
      :is(.monaco-editor.vs-dark, .monaco-editor.vs-dark .monaco-editor-background,
        .monaco-editor.vs-dark .margin) {
        background-color: #1e1e1e !important;
      }
      textarea.openscad-editor {
        background-color: var(--app-surface) !important;
        color: var(--app-text);
      }
    `,
    nethack: `
      #root > main {
        background-color: var(--app-page);
        outline-color: var(--app-line);
        color: var(--fg);
      }
      #root > main > :is(.map-container, .message, .status, .prompt) {
        background-color: #300a24;
      }
      :is(.gear-button, .info-button, .play-again-button, .modal, .settings-row button,
        .settings-grid-slot, .settings-row input[type=text], .settings-rc-textarea) {
        --fg: var(--app-text);
        background-color: var(--app-surface);
        color: var(--app-text);
        border-color: var(--app-line);
      }
      :is(.gear-button, .info-button, .play-again-button, .settings-row button):hover {
        background-color: var(--app-active);
      }
      .modal-close { color: var(--app-text); }
      .settings-note { color: var(--app-muted); }
      #footer a { color: var(--app-accent); }
    `,
  }

  let currentTheme
  let appliedEditorTheme
  let qtHint
  function syncEditor() {
    const editor = globalThis.monaco?.editor
    if (!editor?.setTheme) return
    editorObserver?.disconnect()
    if (!currentTheme || appliedEditorTheme === currentTheme) return
    editor.setTheme(currentTheme === 'dark' ? 'vs-dark' : 'vs')
    appliedEditorTheme = currentTheme
  }

  // Monaco's AMD bundle can become ready after the iframe receives its theme.
  let editorObserver
  if (id === 'cad' && !globalThis.monaco?.editor) {
    editorObserver = new MutationObserver(syncEditor)
    editorObserver.observe(root, { childList: true, subtree: true })
  }

  function syncTheme() {
    const theme = root.dataset.desktopTheme
    if (theme === currentTheme) return
    if (theme !== 'light' && theme !== 'dark') {
      currentTheme = undefined
      style.textContent = ''
      if (qtHint) qtHint.hidden = true
      if (appliedEditorTheme) {
        globalThis.monaco?.editor?.setTheme('vs')
        appliedEditorTheme = undefined
      }
      return
    }
    currentTheme = theme
    if (qtHint) qtHint.hidden = false
    const variables = Object.entries(palettes[theme]).map(([key, color]) => `--app-${key}: ${color}`).join(';')
    style.textContent = `
      :root[data-desktop-theme="${theme}"] {
        color-scheme: ${theme};
        ${variables};
        background: var(--app-page);
        color: var(--app-text);
        ${styles[id]}
      }
    `
    if (id === 'cad') syncEditor()
  }
  new MutationObserver(syncTheme).observe(root, { attributeFilter: ['data-desktop-theme'] })
  syncTheme()

  if (id === 'qt') {
    const addHint = () => {
      const credits = document.querySelector('.credits')
      if (!document.getElementById('screen') || !credits) return
      qtHint = document.createElement('p')
      qtHint.className = 'desktop-qt-theme'
      qtHint.textContent = 'Use Dark mode in Robot Arm to change the scene theme.'
      qtHint.hidden = !currentTheme
      credits.before(qtHint)
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', addHint, { once: true })
    } else {
      addHint()
    }
  }
}
