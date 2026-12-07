// @ts-check
'use strict';
/* Иконка и меню в трее. Меню пересобирается, чтобы галочки отражали состояние. */
const path = require('path');
const { Tray, Menu, nativeImage } = require('electron');
const config = require('./config');

/**
 * @param {{manager: any, settings: any, log: Function, actions: {
 *   openPanel: Function, refreshCatalog: Function, restart: Function,
 *   showStatus: Function, copyDiagnostics: Function, shutdown: Function,
 *   toggleAutoStart: Function, toggleStartWithApp: Function,
 *   toggleCheckUpdates: Function, checkUpdates: Function}}} options
 */
function createTray(options) {
  const { manager, settings, actions, log } = options;
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  let image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) image = nativeImage.createEmpty();
  const tray = new Tray(image);
  tray.setToolTip(config.APP_NAME);

  let mirrors = false;
  let lastTooltip = '';

  function setTooltip(text) {
    if (!text || text === lastTooltip) return;
    lastTooltip = text;
    try {
      tray.setToolTip(text);
    } catch {
      /* трей мог быть уничтожен */
    }
  }

  function update(status) {
    const client = status.connected ? 'подключён' : 'не подключён';
    setTooltip(`Yunex\nКлиент: ${client}\nБаза: ${status.catalog || '—'}`);
  }

  function rebuild() {
    const menu = Menu.buildFromTemplate([
      {
        label: 'Открыть панель',
        click: () => actions.openPanel(),
      },
      {
        label: 'Обновить базу',
        click: () => actions.refreshCatalog(),
      },
      { type: 'separator' },
      {
        label: 'Зеркала для аудио',
        type: 'checkbox',
        checked: mirrors,
        click: (item) => {
          mirrors = item.checked;
          manager
            .setPageSetting({ mirrors })
            .then((ok) => {
              if (!ok) log('mirrors setting is unavailable until the panel loads');
              rebuild();
            })
            .catch(() => {});
        },
      },
      {
        label: 'Запускать Яндекс Музыку вместе с Yunex',
        type: 'checkbox',
        checked: settings.get('startClientWithApp') === true,
        click: (item) => {
          actions.toggleStartWithApp(item.checked);
          rebuild();
        },
      },
      {
        label: 'Автозапуск Yunex',
        type: 'checkbox',
        checked: settings.get('autoStart') === true,
        click: (item) => {
          actions.toggleAutoStart(item.checked);
          rebuild();
        },
      },
      {
        label: 'Проверять обновления автоматически',
        type: 'checkbox',
        checked: settings.get('checkUpdates') === true,
        click: (item) => {
          actions.toggleCheckUpdates(item.checked);
          rebuild();
        },
      },
      {
        label: 'Проверить обновления…',
        click: () => actions.checkUpdates(),
      },
      { type: 'separator' },
      {
        label: 'Перезапустить клиент',
        click: () => actions.restart(),
      },
      {
        label: 'Статус…',
        click: () => actions.showStatus(),
      },
      {
        label: 'Скопировать диагностику',
        click: () => actions.copyDiagnostics(),
      },
      { type: 'separator' },
      {
        label: 'Выход',
        click: () => actions.shutdown(),
      },
    ]);
    tray.setContextMenu(menu);
  }

  /** Подтянуть состояние настроек страницы после подключения. */
  function syncFromPage() {
    manager
      .getPageSettings()
      .then((page) => {
        if (page && typeof page.mirrors === 'boolean') {
          mirrors = page.mirrors;
          rebuild();
        }
      })
      .catch(() => {});
  }

  tray.on('click', () => actions.openPanel());
  rebuild();

  return {
    tray,
    rebuild,
    update,
    setTooltip,
    syncFromPage,
    get mirrors() {
      return mirrors;
    },
  };
}

module.exports = { createTray };
