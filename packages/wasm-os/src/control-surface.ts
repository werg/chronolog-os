// SPDX-License-Identifier: MIT

/** checked, the selected index or indices, the text, or an ARIA state */
export type ControlValue = boolean | number | number[] | string | null
/** An input, textarea, select, button or ARIA widget. Its kind says which of these fields it has. */
export type ControlElement = HTMLElement & Pick<HTMLInputElement, 'type' | 'value' | 'checked' | 'readOnly' | 'maxLength' | 'labels' | 'form'> &
   Pick<HTMLSelectElement, 'multiple' | 'selectedIndex' | 'options'>
export type ControlRecord = { el: ControlElement, kind: string, value: ControlValue }
/** a sequence is the JSON of the others */
export type ControlCommand = ['click', address: string, kind: string] | ['set', address: string, kind: string, value: ControlValue] | ['sequence', commands: string]
/** `command` is null when it was too much to replay */
export type ControlAction = Readonly<{ summary: string, scope: string, command: Readonly<ControlCommand> | null }>
export type ControlCheckpoint = { format: string, controls: { address: string, kind: string, value: ControlValue }[] }

/**
 * Observe and replay bounded browser form interactions. This function can be
 * serialized into a sandboxed renderer without imports.
 */
export function createControlSurface({ root = document, onAction, settleMs = 80 }: { root?: Document | ShadowRoot | HTMLElement, onAction?: (action: ControlAction) => void, settleMs?: number } = {}) {
  const format = 'tendriller-control-surface/v1';
  const limit = 128 * 1024;
  const maxControls = 192;
  const maxElements = 8192;
  const maxValue = 4096;
  const quietMs = Number.isFinite(settleMs) ? Math.min(500, Math.max(12, settleMs)) : 80;
  const doc = ((root.nodeType === 9 ? root : root.ownerDocument) as Document);
  const browser = (doc.defaultView as Window & typeof globalThis); // it runs in a page
  const encoder = new TextEncoder();
  const sensitive = /(?:password|passwd|passcode|secret|token|credential|otp|one.time|auth.code|credit.card|card.number|cc.number|cc.csc|cvv|ssn|social.security)/iu;
  const textInput = new Set(['text', 'search', 'number', 'date', 'datetime-local', 'time', 'month', 'week', 'range', 'color']);
  const watched: Map<Node, MutationObserver> = new Map();
  const seenEvents = new WeakSet();
  const pending: { summary: string, command: ControlCommand }[] = [];
  const maxActions = 24;
  const commandBytes = 2048;
  let revision = 0;
  let overflowing = false;
  let active = true;
  let muted = 0;
  let timer: number | undefined;
  let detail: ControlAction | null = null;
  let baseline: Map<string, ControlValue> = new Map();

  function isPrivate(el: ControlElement) {
    for (let node = (el as HTMLElement | undefined); node?.nodeType === 1;
      node = node.parentElement ?? ((node.getRootNode() as unknown) as { host?: HTMLElement })?.host) {
      if (node.hidden || node.inert || node.getAttribute('aria-hidden') === 'true' ||
          node.hasAttribute('data-private') || node.hasAttribute('data-sensitive') ||
          node.getAttribute('data-control-surface') === 'off') return true;
    }
    const attrs = ['id', 'name', 'autocomplete', 'aria-label', 'placeholder'];
    return attrs.some(name => sensitive.test(el.getAttribute(name) ?? '')) ||
      Array.from(el.labels ?? []).some(label => sensitive.test(label.textContent ?? ''));
  }

  function identify(el: ControlElement): string | null {
    if (isPrivate(el) || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return null;
    const tag = el.localName;
    if (tag === 'input') {
      if (el.readOnly && textInput.has(el.type)) return null;
      if (['checkbox', 'radio'].includes(el.type)) return el.type;
      if (textInput.has(el.type)) return 'input:' + el.type;
      if (['button', 'reset', 'submit'].includes(el.type)) return 'button';
      return null;
    }
    if (tag === 'textarea') return el.readOnly ? null : 'textarea';
    if (tag === 'select') return el.multiple ? 'select:multiple' : 'select';
    if (tag === 'button') return el.hasAttribute('popovertarget') ? null : 'button';
    if (tag === 'a' || el.isContentEditable) return null;
    const role = el.getAttribute('role') ?? '';
    if (['button', 'checkbox', 'switch', 'radio', 'tab', 'option', 'menuitemcheckbox', 'menuitemradio', 'treeitem'].includes(role)) return 'aria:' + role;
    if (['slider', 'spinbutton', 'progressbar', 'scrollbar', 'meter'].includes(role)) return 'aria:number';
    return null;
  }

  function valueOf(el: ControlElement, kind: string): ControlValue {
    if (kind === 'checkbox' || kind === 'radio') return el.checked;
    if (kind === 'select') return el.selectedIndex;
    if (kind === 'select:multiple') return Array.from(el.options, (option, i) => option.selected ? i : -1).filter(i => i >= 0);
    if (kind === 'aria:number') return el.getAttribute('aria-valuenow');
    if (kind.startsWith('aria:')) {
      return el.getAttribute('aria-pressed') ?? el.getAttribute('aria-checked') ??
        el.getAttribute('aria-selected') ?? el.getAttribute('aria-expanded');
    }
    if (kind === 'button') return null;
    return el.value;
  }

  function fingerprint(el: ControlElement) {
    const id = el.getAttribute('id') ?? '';
    const name = el.getAttribute('name') ?? '';
    const metadata = [el.localName, id, name, el.getAttribute('type'), el.getAttribute('role')];
    if (!id && !name) {
      metadata.push(el.getAttribute('aria-label'), el.getAttribute('title'),
        el.localName === 'button' ? el.textContent : Array.from(el.labels ?? [], label => label.textContent).join(' '));
    }
    const label = JSON.stringify(metadata).slice(0, 2048);
    let hash = 2166136261;
    for (let i = 0; i < label.length; i++) hash = Math.imul(hash ^ label.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(16);
  }

  function getRecords({ attach = false } = {}) {
    const records: Map<string, ControlRecord> = new Map();
    const foundRoots: Set<Node> = new Set();
    let count = 0;
    const scan = (node: Document | ShadowRoot | Element, address: string, depth: number) => {
      if (depth > 48 || ++count > maxElements) throw Error('Control surface exceeds its DOM bounds.');
      if (node.nodeType === 1) {
        const el = (node as ControlElement);
        const kind = identify(el);
        if (kind) {
          if (records.size >= maxControls) throw Error('Control surface has too many controls.');
          records.set(address + '~' + fingerprint(el), { el, kind, value: valueOf(el, kind) });
        }
        if (el.shadowRoot) {
          foundRoots.add(el.shadowRoot);
          scan(el.shadowRoot, address + '.s', depth + 1);
        }
      }
      Array.from(node.children ?? []).forEach((child, i) => scan(child, address + '.' + i, depth + 1));
    };
    foundRoots.add(root);
    scan(root, 'r', 0);
    if (attach) {
      for (const [node, observer] of watched) {
        if (!foundRoots.has(node)) unwatch(node, observer);
      }
      for (const node of foundRoots) {
        if (watched.has(node)) continue;
        for (const event of ['input', 'change', 'click']) node.addEventListener(event, capture, true);
        let refreshScheduled = false;
        const observer = new browser.MutationObserver(() => {
          if (refreshScheduled) return;
          refreshScheduled = true;
          queueMicrotask(() => {
            refreshScheduled = false;
            if (!watched.has(node)) return;
            try { getRecords({ attach: true }); } catch { /* The next explicit read reports the bounds. */ }
          });
        });
        observer.observe(node, { childList: true, subtree: true });
        watched.set(node, observer);
      }
    }
    return records;
  }

  function unwatch(node: Node, observer: MutationObserver) {
    observer.disconnect();
    for (const event of ['input', 'change', 'click']) node.removeEventListener(event, capture, true);
    watched.delete(node);
  }

  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

  function bounded(kind: string, value: unknown) {
    if (kind === 'checkbox' || kind === 'radio') return typeof value === 'boolean';
    if (kind === 'select') return typeof value === 'number' && Number.isInteger(value) && value >= -1 && value < 4096;
    if (kind === 'select:multiple') return Array.isArray(value) && value.length <= 192 &&
      value.every((index, i) => Number.isInteger(index) && index >= 0 && index < 4096 && (i === 0 || index > value[i - 1]));
    if (kind === 'aria:number') return value === null || typeof value === 'string' && /^-?(?:\d{1,15})(?:\.\d{1,15})?$/u.test(value);
    if (kind.startsWith('aria:')) return value === null || typeof value === 'string' && ['true', 'false', 'mixed', 'undefined'].includes(value);
    return typeof value === 'string' && value.length <= maxValue;
  }

  function serialize(records: Map<string, ControlRecord>) {
    const controls: ControlCheckpoint['controls'] = [];
    for (const [address, { kind, value }] of records) {
      if (kind === 'button' || kind === 'aria:button' && value === null) continue;
      if (!bounded(kind, value)) throw Error('Control value exceeds its bounds.');
      controls.push({ address, kind, value });
    }
    const text = JSON.stringify({ format, controls });
    if (encoder.encode(text).byteLength > limit) throw Error('Control checkpoint exceeds 128 KiB.');
    return text;
  }

  const describeControl = (kind: string) => (({
    button: 'Activate button', checkbox: 'Toggle checkbox', radio: 'Select radio option',
    select: 'Choose option', 'select:multiple': 'Choose options', 'input:range': 'Adjust slider',
  } as Record<string, string>))[kind] ?? (kind.startsWith('aria:') ? 'Activate control' : 'Edit field');

  function safeButton(el: ControlElement) {
    if (!el.form || (el.type !== 'submit' && el.type !== 'reset')) return true;
    return !Array.from((el.form.elements as Iterable<ControlElement>)).some(node =>
      ['password', 'file', 'hidden', 'email', 'tel', 'url'].includes(node.type) || isPrivate(node));

  }

  function capture(event: Event) {
    if (!active || muted || !event.isTrusted || seenEvents.has(event)) return;
    seenEvents.add(event);
    try {
      const current = getRecords({ attach: true });
      const path = event.composedPath();
      const entry = [...current].find(([, record]) => path.includes(record.el));
      if (!entry) return;
      const [address, record] = entry;
      const click = event.type === 'click';
      const activate = record.kind === 'button' || record.kind.startsWith('aria:') && record.kind !== 'aria:number';
      if (click !== activate || click && !safeButton(record.el)) return;
      const last = pending.at(-1)?.command;
      const replaces = !click && last?.[0] === 'set' && last[1] === address;
      if (!click && !bounded(record.kind, record.value)) return;
      if (replaces) pending.pop();
      if (click || !same(record.value, baseline.get(address)) ||
          pending.some(action => action.command[1] === address)) {
        const command: ControlCommand = click ? ['click', address, record.kind] :
          ['set', address, record.kind, record.kind === 'select:multiple' ? JSON.stringify(record.value) : record.value];
        if (pending.length < maxActions) pending.push({ summary: describeControl(record.kind), command });
        else overflowing = true;
      }
      revision++;
      browser.clearTimeout(timer);
      timer = browser.setTimeout(flush, quietMs);
    } catch { /* Leave an unsupported or oversized input local. */ }
  }

  async function flush() {
    timer = undefined;
    if (!active || muted) return;
    const captured = revision;
    try {
      await afterQuiet();
      if (!active || muted || captured !== revision) return;
      const actions = pending.splice(0);
      baseline = new Map([...getRecords({ attach: true })].map(([address, { value }]) => [address, value]));
      const first = actions[0];
      if (!first) return;
      const proposed: ControlCommand = actions.length === 1 ? first.command :
        ['sequence', JSON.stringify(actions.map(action => action.command))];
      const command = !overflowing && encoder.encode(JSON.stringify(proposed)).byteLength <= commandBytes
        ? Object.freeze(proposed) : null;
      overflowing = false;
      const action = detail = Object.freeze({ summary: actions.length === 1 ? first.summary : 'Update controls', scope: 'Controls', command });
      onAction?.(action);
    } catch {
      if (captured === revision) {
        pending.length = 0;
        overflowing = false;
      }
    }
  }

  const sleep = () => new Promise(resolve => browser.setTimeout(resolve, quietMs));
  async function afterQuiet() {
    let last = serialize(getRecords());
    for (let i = 0; i < 4; i++) {
      await sleep();
      const next = serialize(getRecords());
      if (next === last) return;
      last = next;
    }
    throw Error('Control surface did not settle.');
  }

  function setProperty(el: Element, key: string, value: unknown) {
    let prototype = Object.getPrototypeOf(el);
    while (prototype) {
      const setter = Object.getOwnPropertyDescriptor(prototype, key)?.set;
      if (setter) {
        setter.call(el, value);
        return;
      }
      prototype = Object.getPrototypeOf(prototype);
    }
    throw Error('Control setter is unavailable.');
  }

  function dispatch(el: Element) {
    el.dispatchEvent(new browser.Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new browser.Event('change', { bubbles: true, composed: true }));
  }

  function apply(record: ControlRecord, value: ControlValue) {
    const { el, kind } = record;
    if (same(record.value, value)) return;
    if (kind === 'checkbox' || kind === 'radio') {
      // The native click path also runs controlled-input change handlers.
      if (kind === 'checkbox' || value) el.click();
      else {
        setProperty(el, 'checked', false);
        dispatch(el);
      }
    } else if (kind === 'select:multiple') {
      const chosen = (value as number[]);
      if (chosen.some(index => index >= el.options.length)) throw Error('Control option is unavailable.');
      for (const [i, option] of Array.from(el.options).entries()) setProperty(option, 'selected', chosen.includes(i));
      dispatch(el);
    } else if (kind === 'select') {
      if ((value as number) >= el.options.length) throw Error('Control option is unavailable.');
      setProperty(el, 'selectedIndex', value);
      dispatch(el);
    } else if (kind.startsWith('input:') || kind === 'textarea') {
      setProperty(el, 'value', value);
      dispatch(el);
    } else if (kind.startsWith('aria:') && kind !== 'aria:number' && safeButton(el)) {
      el.click();
    }
  }

  function find(command: unknown, records: Map<string, ControlRecord>) {
    if (!Array.isArray(command) || command.length < 3 || command.length > 4 ||
        typeof command[1] !== 'string' || command[1].length > 320) throw Error('Invalid control action.');
    const [verb, address, kind] = command;
    const record = records.get(address);
    if (!record || record.kind !== kind || !['click', 'set'].includes(verb)) throw Error('Control action target is unavailable.');
    return record;
  }

  function validValue(record: ControlRecord, value: unknown): value is ControlValue {
    const { el, kind } = record;
    if (!bounded(kind, value)) return false;
    if (kind === 'select') return Number(value) < el.options.length;
    if (kind === 'select:multiple') return (value as number[]).every(index => index < el.options.length);
    if (kind.startsWith('input:') || kind === 'textarea') {
      const text = (value as string);
      const probe = (el.cloneNode(false) as ControlElement);
      probe.value = text;
      return probe.value === text && (el.maxLength < 0 || text.length <= el.maxLength);
    }
    return true;
  }

  function prepareAction(command: unknown, records: Map<string, ControlRecord>): { verb: 'click' | 'set', address: string, kind: string, value?: ControlValue } {
    const record = find(command, records);
    const action = (command as ['click' | 'set', address: string, kind: string, value?: unknown]); // as `find` checked
    const [verb, address, kind, encoded] = action;
    if (verb === 'click') {
      if (action.length !== 3 || kind !== 'button' && (!kind.startsWith('aria:') || kind === 'aria:number') || !safeButton(record.el)) {
        throw Error('Control cannot be activated.');
      }
      return { verb, address, kind };
    }
    let value = encoded;
    if (kind === 'select:multiple' && typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw Error('Invalid control selection.'); }
    }
    if (action.length !== 4 || kind.startsWith('aria:') || kind === 'button' || !validValue(record, value)) {
      throw Error('Invalid control action value.');
    }
    return { verb, address, kind, value };
  }

  async function mutate(fn: () => Promise<void>) {
    if (!active || muted) throw Error('Control surface is unavailable.');
    browser.clearTimeout(timer);
    timer = undefined;
    pending.length = 0;
    overflowing = false;
    revision++;
    muted++;
    const cancelSubmit = (event: Event) => event.preventDefault();
    const submitRoots = new Set([doc, ...watched.keys()]);
    for (const node of submitRoots) node.addEventListener('submit', cancelSubmit, true);
    try {
      await fn();
      await afterQuiet();
    } finally {
      for (const node of submitRoots) node.removeEventListener('submit', cancelSubmit, true);
      muted--;
      baseline = new Map([...getRecords({ attach: active })].map(([address, { value }]) => [address, value]));
    }
  }

  baseline = new Map([...getRecords({ attach: true })].map(([address, { value }]) => [address, value]));

  return {
    observe: () => serialize(getRecords({ attach: active })),
    save: () => encoder.encode(serialize(getRecords({ attach: active }))),
    describe: () => detail,
    async restore(bytes: Uint8Array) {
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > limit) throw Error('Invalid control checkpoint bytes.');
      let saved: ControlCheckpoint;
      try { saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw Error('Invalid control checkpoint JSON.'); }
      const records = getRecords();
      const expected = (JSON.parse(serialize(records)) as ControlCheckpoint).controls;
      if (saved?.format !== format || Object.keys(saved).length !== 2 || !Array.isArray(saved.controls) || saved.controls.length !== expected.length) {
        throw Error('Control checkpoint structure does not match.');
      }
      for (const [i, entry] of saved.controls.entries()) {
        const target = expected[i];
        if (!target || !entry || Object.keys(entry).length !== 3 || entry.kind !== target.kind ||
            entry.address !== target.address || !validValue((records.get(target.address) as ControlRecord), entry.value)) {
          throw Error('Invalid control checkpoint entry.');
        }
      }
      await mutate(async () => {
        for (const entry of saved.controls) {
          const record = getRecords().get(entry.address);
          if (!record || record.kind !== entry.kind) throw Error('Control checkpoint target changed during restore.');
          apply(record, entry.value);
          // Let controlled components flush microtasks before the next field.
          await Promise.resolve();
        }
      });
      const canonical = JSON.stringify({ format, controls: saved.controls.map(({ address, kind, value }) => ({ address, kind, value })) });
      if (serialize(getRecords()) !== canonical) throw Error('Control checkpoint did not restore completely.');
    },
    async perform(command: unknown) {
      if (!Array.isArray(command) || encoder.encode(JSON.stringify(command)).byteLength > commandBytes) {
        throw Error('Invalid control action.');
      }
      let commands: unknown[] = [command];
      if (command[0] === 'sequence') {
        if (command.length !== 2 || typeof command[1] !== 'string') throw Error('Invalid control sequence.');
        try { commands = JSON.parse(command[1]); }
        catch { throw Error('Invalid control sequence.'); }
        if (!Array.isArray(commands) || !commands.length || commands.length > maxActions) {
          throw Error('Invalid control sequence.');
        }
      }
      const records = getRecords();
      const plan = commands.map(action => prepareAction(action, records));
      await mutate(async () => {
        for (const { verb, address, kind, value } of plan) {
          const record = getRecords().get(address);
          if (!record || record.kind !== kind || verb === 'click' && !safeButton(record.el)) {
            throw Error('Control action target changed during replay.');
          }
          if (verb === 'click') record.el.click();
          else apply(record, value ?? null);
          await Promise.resolve();
        }
      });
      const only = plan.length === 1 ? plan[0] : undefined;
      if (only && only.verb === 'set') {
        const { address, kind, value } = only;
        const target = getRecords().get(address);
        if (!target || target.kind !== kind || !same(target.value, value)) throw Error('Control action did not settle at the requested value.');
      }
    },
    destroy() {
      if (!active) return;
      active = false;
      browser.clearTimeout(timer);
      pending.length = 0;
      overflowing = false;
      revision++;
      for (const [node, observer] of watched) unwatch(node, observer);
    },
  };
}
