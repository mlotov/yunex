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
