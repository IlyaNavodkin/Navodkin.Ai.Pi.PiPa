function observeNativeInput(fieldId, buttonId) {
  const events = [];
  window.pipaFixtureInputEvents = events;
  function record(event) {
    const id = event.target?.id;
    const target = id === fieldId ? 'field' : id === buttonId ? 'button' : event.type === 'wheel' ? 'page' : null;
    if (!target) return;
    if (events.length === 64) events.shift();
    events.push({ type: event.type, target, trusted: event.isTrusted, focused: event.target === document.activeElement,
      ...(event instanceof KeyboardEvent ? { key: event.key } : {}),
      ...(event instanceof WheelEvent ? { deltaY: event.deltaY } : {}) });
  }
  for (const type of ['mousedown', 'mouseup', 'click', 'focus', 'beforeinput', 'input', 'keydown', 'keyup', 'wheel']) {
    document.addEventListener(type, record, { capture: true, passive: true });
  }
}

function nativeInputWitness(fieldId, buttonId) {
  return `<script>(${observeNativeInput})(${JSON.stringify(fieldId)}, ${JSON.stringify(buttonId)});</script>`;
}

// Exercise the native event route independently of BrowserRuntime's tagged Pi input.
async function manualKey(app, url) {
  await app.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows()[0];
    const contents = window.contentView.children.find(child =>
      child.getVisible() && child.webContents?.getURL() === url)?.webContents;
    if (!contents) throw Error('Expected the shared page to be visible');
    contents.focus();
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' });
  }, url);
}

module.exports = { nativeInputWitness, manualKey };
