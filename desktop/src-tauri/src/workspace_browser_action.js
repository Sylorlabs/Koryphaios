// Runs only in an isolated content world. WebKit supplies the argument as
// data. A new document has no observation or retained element references.
function workspaceBrowserAction(requestJSON) {
  'use strict';
  const { action, origin, expiresAt } = JSON.parse(requestJSON);
  const error = (message) => JSON.stringify({ error: message });
  const valid = () =>
    window === window.top &&
    location.origin === origin &&
    Number.isSafeInteger(expiresAt) &&
    Date.now() < expiresAt;
  if (!valid()) return error('Browser tab changed or request expired.');

  const state = (globalThis.__koryBrowserActions ??= {
    elements: new Map(),
    observedAt: 0,
    interrupted: false,
    watching: false,
  });
  if (!state.watching) {
    state.watching = true;
    for (const name of [
      'pointerdown',
      'keydown',
      'beforeinput',
      'wheel',
      'touchstart',
      'paste',
      'drop',
    ]) {
      window.addEventListener(
        name,
        (event) => {
          if (event.isTrusted) state.interrupted = true;
        },
        { capture: true, passive: true },
      );
    }
  }
  const blocked =
    'input[type=password],input[type=file],[autocomplete~=current-password],[autocomplete~=new-password],[autocomplete~=one-time-code]';
  const controls =
    'a[href],button,textarea,input:not([type=hidden]),select,summary,[role=button],[role=link],[role=checkbox],[tabindex]';
  const editable =
    'textarea,input:not([type]),input[type=text],input[type=search],input[type=url],input[type=tel],input[type=email]';
  const restricted = (element) => {
    const linked = element.closest('label')?.control;
    const anchor = element.closest('a[href]');
    return (
      element.closest(blocked) ||
      linked?.matches(blocked) ||
      (anchor && !['http:', 'https:'].includes(anchor.protocol))
    );
  };
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    return (
      rect.height &&
      rect.width &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < innerHeight &&
      rect.left < innerWidth &&
      getComputedStyle(element).visibility === 'visible'
    );
  };
  const disabled = (element) => !!element.closest(':disabled,[inert],[aria-disabled=true]');
  const normalize = (s) => (s || '').slice(0, 512).replace(/\s+/g, ' ').trim().slice(0, 160);

  if (action.kind === 'listElements' || action.kind === 'observe') {
    const token = crypto.getRandomValues(new Uint32Array(3)).join('-');
    const elements = [];
    state.elements.clear();
    state.interrupted = false;
    state.observedAt = Date.now();
    let scanned = 0;
    for (const element of document.querySelectorAll(controls)) {
      if (++scanned > 2000 || elements.length >= 100) break;
      if (!(element instanceof HTMLElement) || restricted(element) || !visible(element)) continue;
      const rect = element.getBoundingClientRect();
      const elementId = token + '-' + elements.length;
      const enabled = !disabled(element);
      const canType = element.matches(editable) && !element.readOnly;
      const name = normalize(
        element.getAttribute('aria-label') ||
          element.labels?.[0]?.innerText ||
          element.getAttribute('placeholder') ||
          element.getAttribute('title') ||
          (!element.matches('input,textarea') && element.innerText),
      );
      state.elements.set(elementId, element);
      elements.push({
        elementId,
        name,
        enabled,
        role: normalize(element.getAttribute('role')) || element.localName,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        actions: enabled ? ['click', 'key', ...(canType ? ['type'] : [])] : [],
      });
    }
    // Keep field values, hidden nodes and script/style text out of the observation.
    let text = '';
    if (action.kind === 'observe' && document.body) {
      const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let i = 0; i < 4000 && text.length < 6000; i++) {
        const node = nodes.nextNode();
        if (!node) break;
        const parent = node.parentElement;
        if (
          !parent ||
          parent.closest(
            'script,style,template,noscript,textarea,select,[hidden],[aria-hidden=true]',
          ) ||
          !visible(parent)
        )
          continue;
        const chunk = node.data.slice(0, 6000).trim();
        if (chunk) text += chunk + '\n';
      }
    }
    return JSON.stringify({
      elements,
      text: text.slice(0, 6000) || 'Found ' + elements.length + ' visible controls.',
    });
  }

  if (state.interrupted) {
    const message = 'The user interacted with this tab. Re-observe before continuing.';
    return JSON.stringify({ text: message, interference: { kind: 'user-input', message } });
  }
  if (!state.observedAt || Date.now() - state.observedAt > 30000)
    return error('Observe this browser tab again before acting.');
  let element;
  if (action.elementId !== undefined) {
    element = state.elements.get(action.elementId);
  } else if (action.kind === 'click' || action.kind === 'doubleClick') {
    if (!Number.isFinite(action.x) || !Number.isFinite(action.y))
      return error('Invalid coordinates.');
    element = document.elementFromPoint(action.x, action.y);
  } else if (action.kind === 'scroll') {
    element = document.scrollingElement;
  } else {
    element = document.activeElement;
  }
  if (
    !(element instanceof HTMLElement) ||
    !element.isConnected ||
    element.ownerDocument !== document ||
    disabled(element) ||
    restricted(element) ||
    !visible(element)
  ) {
    return error('The selected control is unavailable or restricted. Observe the tab again.');
  }
  const rect = element.getBoundingClientRect();
  const cursor = {
    x: Math.max(0, Math.min(1, (rect.left + rect.width / 2) / innerWidth)),
    y: Math.max(0, Math.min(1, (rect.top + rect.height / 2) / innerHeight)),
  };
  if (!valid()) return error('Browser action expired.');
  switch (action.kind) {
    case 'click':
    case 'doubleClick':
      if (action.button && action.button !== 'left')
        return error('Only primary clicks are available.');
      element.click();
      if (action.kind === 'doubleClick') {
        if (!valid() || !element.isConnected || restricted(element))
          return error('Control changed during double-click.');
        element.click();
        element.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }),
        );
      }
      break;
    case 'type': {
      if (
        !element.matches(editable) ||
        element.readOnly ||
        typeof action.text !== 'string' ||
        action.text.length > 16384
      )
        return error('Select a writable text field.');
      const options = { data: action.text, inputType: 'insertText', bubbles: true };
      if (!element.dispatchEvent(new InputEvent('beforeinput', { ...options, cancelable: true })))
        return error('Text input was cancelled.');
      if (
        !valid() ||
        !element.isConnected ||
        !element.matches(editable) ||
        restricted(element) ||
        element.readOnly ||
        disabled(element)
      )
        return error('Text field changed.');
      if (element.selectionStart === null) element.value += action.text;
      else element.setRangeText(action.text, element.selectionStart, element.selectionEnd, 'end');
      element.dispatchEvent(new InputEvent('input', options));
      break;
    }
    case 'key': {
      if (
        ![
          'Enter',
          'Escape',
          'Tab',
          'ArrowUp',
          'ArrowDown',
          'ArrowLeft',
          'ArrowRight',
          'Home',
          'End',
          ' ',
        ].includes(action.key)
      )
        return error('This key is not supported in browser tabs.');
      const options = { key: action.key, bubbles: true, cancelable: true };
      const proceed = element.dispatchEvent(new KeyboardEvent('keydown', options));
      if (
        proceed &&
        action.key === 'Enter' &&
        valid() &&
        element.isConnected &&
        !restricted(element)
      ) {
        if (element.matches('a[href],button')) element.click();
        else if (element.matches('input') && element.form && !element.form.querySelector(blocked))
          element.form.requestSubmit();
      }
      element.dispatchEvent(new KeyboardEvent('keyup', options));
      return JSON.stringify({ text: 'Dispatched a synthetic key event to the page.', cursor });
    }
    case 'scroll':
      if (!Number.isInteger(action.delta) || Math.abs(action.delta) > 100)
        return error('Invalid scroll amount.');
      element.scrollBy(0, action.delta * 40);
      break;
    default:
      return error('Unsupported browser action.');
  }
  return JSON.stringify({ text: 'Browser action dispatched.', cursor });
}
