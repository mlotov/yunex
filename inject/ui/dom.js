/* Мелкие DOM-хелперы панели. */

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [cls]
 * @param {string|number|null} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = String(text);
  return n;
}

export function logo(cls) {
  const box = el('span', cls);
  const waves = el('span', 'waves');
  box.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 6; i++) waves.append(el('i'));
  box.append(waves);
  return box;
}

export function glyph(button, name) {
  if (button.dataset.glyph === name) return;
  button.dataset.glyph = name;
  if (name === 'settings') {
    button.innerHTML =
      '<svg class="glyph glyph-settings-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path fill="currentColor" d="M19.14 12.94a7.43 7.43 0 0 0 .05-.94 7.43 7.43 0 0 0-.05-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.35 7.35 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58a7.43 7.43 0 0 0-.05.94c0 .32.02.63.05.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.4 1.05.72 1.63.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96c.22.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"/>' +
      '</svg>';
    button.setAttribute('aria-label', button.getAttribute('aria-label') || 'Настройки');
    return;
  }
  const icon = el('span', 'glyph glyph-' + name);
  icon.setAttribute('aria-hidden', 'true');
  button.replaceChildren(icon);
}

export function iconButton(cls, icon, label) {
  const b = el('button', cls);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  glyph(b, icon);
  return b;
}
