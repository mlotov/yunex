/* Перетаскивание панели и позиционирование относительно краёв окна. */

const DRAG_THRESHOLD = 8;
const POS_KEY = 'ymu:ui:pos:v1';

export const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

/**
 * @param {{host: HTMLElement, getPanel: () => HTMLElement|null}} options
 */
export function createDrag(options) {
  const host = options.host;
  const getPanel = options.getPanel;
  let posApplied = false;
  let suppressClick = false;
  let suppressTimer = 0;

  function move(x, y) {
    if (!host) return;
    host.style.left = Math.round(x) + 'px';
    host.style.top = Math.round(y) + 'px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  }

  function save(x, y) {
    try {
      localStorage.setItem(POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
    } catch {
      /* приватный режим */
    }
  }

  function restore() {
    if (!host || posApplied) return;
    posApplied = true;
    let p = null;
    try {
      p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    } catch {
      /* повреждённая позиция */
    }
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    const w = host.offsetWidth || 46;
    const h = host.offsetHeight || 46;
    move(
      clamp(p.x, 8, Math.max(8, innerWidth - w - 8)),
      clamp(p.y, 8, Math.max(8, innerHeight - h - 8)),
    );
  }

  function place() {
    const panel = getPanel();
    if (!panel || panel.hidden) return;
    const hr = host.getBoundingClientRect();
    panel.classList.remove('below');
    panel.style.maxHeight = '';
    panel.style.setProperty('--panel-shift', '0px');
    const h = panel.offsetHeight;
    const spaceAbove = Math.max(0, hr.top - 18);
    const spaceBelow = Math.max(0, innerHeight - hr.bottom - 18);
    const below = spaceBelow > spaceAbove;
    panel.classList.toggle('below', below);
    const space = below ? spaceBelow : spaceAbove;
    if (h > space) panel.style.maxHeight = Math.max(180, Math.round(space)) + 'px';
    const r = panel.getBoundingClientRect();
    let shift = 0;
    if (r.right > innerWidth - 8) shift = innerWidth - 8 - r.right;
    if (r.left + shift < 8) shift = 8 - r.left;
    panel.style.setProperty('--panel-shift', Math.round(shift) + 'px');
  }

  function clampToViewport() {
    if (!host) return;
    const r = host.getBoundingClientRect();
    const w = host.offsetWidth;
    const h = host.offsetHeight;
    const x = clamp(r.left, 8, Math.max(8, innerWidth - w - 8));
    const y = clamp(r.top, 8, Math.max(8, innerHeight - h - 8));
    if (x !== r.left || y !== r.top) move(x, y);
    place();
  }

  /**
   * @param {HTMLElement} handle
   * @param {boolean} markClick гасить клик после перетаскивания кнопки-иконки
   * @param {boolean} ignoreInteractive не начинать drag с кнопок/полей
   */
  function setup(handle, markClick, ignoreInteractive) {
    let st = null;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.isPrimary === false) return;
      if (
        ignoreInteractive &&
        e.target instanceof Element &&
        e.target.closest('button,input,a,summary,select,textarea')
      )
        return;
      if (markClick) {
        suppressClick = false;
        clearTimeout(suppressTimer);
      }
      const r = host.getBoundingClientRect();
      st = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* указатель уже отпущен */
      }
    });
    handle.addEventListener('pointermove', (e) => {
      if (!st || e.pointerId !== st.id) return;
      const dx = e.clientX - st.x;
      const dy = e.clientY - st.y;
      if (!st.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        st.moved = true;
        handle.classList.add('dragging');
        document.documentElement.style.userSelect = 'none';
      }
      e.preventDefault();
      const w = host.offsetWidth;
      const h = host.offsetHeight;
      move(
        clamp(st.left + dx, 8, Math.max(8, innerWidth - w - 8)),
        clamp(st.top + dy, 8, Math.max(8, innerHeight - h - 8)),
      );
    });
    const finish = (e) => {
      if (!st || e.pointerId !== st.id) return;
      const moved = st.moved;
      st = null;
      handle.classList.remove('dragging');
      document.documentElement.style.userSelect = '';
      if (moved) {
        if (markClick) {
          // Гасим только тот клик, который браузер может выдать сразу после
          // перетаскивания, и снимаем флаг по таймеру, чтобы он не «съел»
          // следующий обычный клик.
          suppressClick = true;
          clearTimeout(suppressTimer);
          suppressTimer = setTimeout(() => {
            suppressClick = false;
          }, 400);
        }
        const r = host.getBoundingClientRect();
        save(r.left, r.top);
        place();
      }
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        /* указатель уже отпущен */
      }
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }

  function consumeSuppressedClick() {
    if (!suppressClick) return false;
    suppressClick = false;
    return true;
  }

  return { move, save, restore, place, clampToViewport, setup, consumeSuppressedClick };
}
