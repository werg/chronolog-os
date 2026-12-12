// SPDX-License-Identifier: MIT
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { history, undo, defaultKeymap, historyKeymap } from '@codemirror/commands';
import { html } from '@codemirror/lang-html';
import { HighlightStyle, syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { searchKeymap } from '@codemirror/search';

const scenes = [
  `<svg xmlns="http://www.w3.org/2000/svg"
     viewBox="0 0 480 420">
  <defs>
    <linearGradient id="sky" x2="0" y2="1">
      <stop stop-color="#5330b8"/>
      <stop offset="1" stop-color="#ff996d"/>
    </linearGradient>
  </defs>
  <rect width="480" height="420" rx="28"
        fill="url(#sky)"/>
  <circle cx="298" cy="170" r="95" fill="#ffda91"/>
  <path fill="#a14d99"
    d="M0 220L90 115 205 238 273 194 365 263 480 140V420H0Z"/>
  <path fill="#432572"
    d="M0 160L173 294 248 251 313 281 480 210V420H0Z"/>
  <path fill="#171c49"
    d="M0 320Q185 250 270 340T480 290V420H0Z"/>
  <text x="32" y="382" fill="white"
    font-family="monospace" font-size="17"
    letter-spacing="5">DUSK / 01</text>
</svg>`,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 420">
  <rect width="480" height="420" fill="#082c39" rx="28"/>
  <g transform="translate(240 210)"
     fill="none" stroke="#52ffd4" stroke-width="2">
${Array.from({ length: 18 }, (_, i) =>
    '    <ellipse rx="178" ry="56" transform="rotate(' + i*10 + ')"/>').join('\n')}
  </g>
  <circle cx="240" cy="210" r="35" fill="#ffd873"/>
</svg>`,
];
const bridge = window.chronologDesktop;
const theme = new Compartment();
const evening = HighlightStyle.define([
  { tag: tags.tagName, color: '#78e7bb' },
  { tag: tags.attributeName, color: '#92d8ff' },
  { tag: tags.attributeValue, color: '#ffcb91' },
  { tag: tags.string, color: '#ffcb91' },
  { tag: tags.comment, color: '#b3c0bd', fontStyle: 'italic' },
]);
function appearance() {
  const dark = document.documentElement.dataset.desktopTheme === 'dark';
  return [EditorView.theme({}, {dark}), syntaxHighlighting(dark ? evening : defaultHighlightStyle)];
}
const source = () => view.state.doc.toString();
const image = document.querySelector('img');
const status = document.querySelector('output');
function render() {
  // Image mode keeps SVG inert. Never insert a room document into the DOM.
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source());
  status.textContent = view.state.doc.lines + ' lines · SVG';
}
image.onerror = () => { status.textContent = 'Check SVG syntax'; };
const view = new EditorView({
  parent: document.querySelector('#code'), doc: scenes[0],
  extensions: [theme.of(appearance()), lineNumbers(), highlightActiveLine(), EditorView.lineWrapping,
    history(), html({matchClosingTags:false}),
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
    EditorState.changeFilter.of(tr => tr.newDoc.length <= 256 * 1024),
    EditorView.updateListener.of(update => {
      if (update.docChanged) { render(); bridge.changed(); }
    })],
});
new MutationObserver(() => view.dispatch({effects: theme.reconfigure(appearance())}))
  .observe(document.documentElement, {attributes:true, attributeFilter:['data-desktop-theme']});
const replace = insert => view.dispatch({ changes:{from:0,to:view.state.doc.length,insert}, selection:{anchor:0} });
document.querySelector('#sample').onclick = () => replace(source() === scenes[1] ? scenes[0] : scenes[1]);
document.querySelector('#undo').onclick = () => undo(view);
document.querySelector('#download').onclick = () => {
  const a = document.createElement('a');
  a.download = 'scene.svg';
  a.href = image.src;
  a.click();
};
render();
bridge.register({
  mode: 'project',
  label: () => 'SVG · ' + view.state.doc.lines + ' lines',
  describe: () => ({scope:'SVG source',summary:'Edit vector drawing'}),
  save: () => new TextEncoder().encode(JSON.stringify({source:source()})),
  restore(bytes) {
    const doc = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if (typeof doc.source !== 'string' || doc.source.length > 256 * 1024) throw Error('Invalid SVG document.');
    replace(doc.source);
  },
});
