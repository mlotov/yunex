/* Перетаскивание панели и позиционирование относительно краёв окна.
 *
 * Позиция хранится не в пикселях от левого верхнего угла, а как привязка к
 * ближайшим краям окна. Иначе после ресайза окна иконка оставалась в старой
 * точке экрана и больше не совпадала со своим местом в интерфейсе клиента:
 * правый/нижний край «уезжал», а иконка висела в пустоте.
 */

const DRAG_THRESHOLD = 8;
const POS_KEY = 'ymu:ui:pos:v2';
const LEGACY_POS_KEY = 'ymu:ui:pos:v1';

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

/**
 * @typedef {{h: 'left'|'right', v: 'top'|'bottom', dx: number, dy: number}} Anchor
 */

/**
 * @param {{host: HTMLElement, getPanel: () => HTMLElement|null}} options
 */
export function createDrag(options) {
  const host = options.host;
  const getPanel = options.getPanel;
  let posApplied = false;
  let suppressClick = false;
  let suppressTimer = 0;
  /** @type {Anchor|null} */
  let anchor = null;

  function viewport() {
    const w = host.offsetWidth || 48;
    const h = host.offsetHeight || 48;
    return { w, h, maxX: Math.max(8, innerWidth - w - 8), maxY: Math.max(8, innerHeight - h - 8) };
  }

  function placeAt(x, y) {
    if (!host) return;
    host.style.left = Math.round(x) + 'px';
    host.style.top = Math.round(y) + 'px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  }

  /** Привязка к ближайшим краям по текущему положению иконки. */
  function capture() {
    const r = host.getBoundingClientRect();
    const left = r.left;
    const right = innerWidth - r.right;
    const top = r.top;
    const bottom = innerHeight - r.bottom;
    anchor = {
      h: left <= right ? 'left' : 'right',
      v: top <= bottom ? 'top' : 'bottom',
      dx: Math.round(left <= right ? left : right),
      dy: Math.round(top <= bottom ? top : bottom),
    };
    save();
  }

  /** Применить сохранённую привязку к текущему размеру окна. */
  function reflow() {
    if (!host) return;
    if (!anchor) {
      // Первый запуск: раскладка по умолчанию задана в CSS (18px / 54px),
      // дальше ресайз окна не должен её терять.
      const r = host.getBoundingClientRect();
      anchor = {
        h: 'left',
        v: 'bottom',
        dx: Math.round(r.left) || 18,
        dy: Math.round(innerHeight - r.bottom) || 54,
      };
    }
    const { w, h, maxX, maxY } = viewport();
    const x = anchor.h === 'left' ? anchor.dx : innerWidth - w - anchor.dx;
    const y = anchor.v === 'top' ? anchor.dy : innerHeight - h - anchor.dy;
    placeAt(clamp(x, 8, maxX), clamp(y, 8, maxY));
    place();
  }

  function save() {
    if (!anchor) return;
    try {
      localStorage.setItem(POS_KEY, JSON.stringify(anchor));
    } catch {
      /* приватный режим */
    }
  }

  function restore() {
    if (!host || posApplied) return;
    posApplied = true;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    } catch {
      /* повреждённая позиция */
    }
    if (saved && ['left', 'right'].includes(saved.h) && ['top', 'bottom'].includes(saved.v)) {
      anchor = {
        h: saved.h,
        v: saved.v,
        dx: Number(saved.dx) || 0,
        dy: Number(saved.dy) || 0,
      };
    } else {
      // Позиция старого формата (пиксели от краёв экрана): переводим в привязку.
      let legacy = null;
      try {
        legacy = JSON.parse(localStorage.getItem(LEGACY_POS_KEY) || 'null');
      } catch {
        /* нет старой позиции */
      }
      if (legacy && Number.isFinite(legacy.x) && Number.isFinite(legacy.y)) {
        const { w, h } = viewport();
        placeAt(
          clamp(legacy.x, 8, Math.max(8, innerWidth - w - 8)),
          clamp(legacy.y, 8, Math.max(8, innerHeight - h - 8)),
        );
        capture();
      }
    }
    reflow();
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

  /** Ресайз окна: вернуть иконку на её место у того же края. */
  function clampToViewport() {
    if (!host) return;
    reflow();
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
      const { maxX, maxY } = viewport();
      placeAt(clamp(st.left + dx, 8, maxX), clamp(st.top + dy, 8, maxY));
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
        capture();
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

  return { restore, place, clampToViewport, setup, consumeSuppressedClick };
}
