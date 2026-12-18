/**
 * Settings: channel list behaviour, what to hide, playback, storage (with
 * sizes and Clear buttons for everything Respos stores), and About.
 */
import { h } from '../util/dom.js';
import { Screen } from '../ui/router.js';
import { focus } from '../nav/focus.js';
import {
  LOGO_BUDGETS_MB, REFRESH_POLICIES, START_MODES, TUNE_TIMEOUTS,
  getSettings, resetSettings, updateSettings,
} from '../settings.js';
import {
  catalog, catalogBytes, catalogCount, clearCatalogs, deleteCatalog, loadActive, refresh, refreshCatalogEpgMatches, reloadActive,
} from '../catalog/catalog.js';
import { activeSource, addSource, listSources, normaliseUrl, removeSource, resetSources, setActiveSource, updateSource } from '../catalog/sources.js';
import {
  clearFailed, clearRecent, failedCount, favouriteCount, forgetSource, recentCount, resetUserData,
} from '../userdata.js';
import { clearLogoCache, logoStats } from '../cache/logoCache.js';
import {
  chooseOption, confirmDialog, openModal, pickBySearch, promptText, toast,
} from '../ui/overlay.js';
import { formatBytes, plural } from '../util/format.js';
import { openSection } from '../ui/navigate.js';
import {
  PROJECT, UPSTREAM, aboutContent,
} from './about.js';
import { showLink } from '../ui/linkDialog.js';
import { getEpgChannelList, getEpgStatus, refreshEpgSource, removeEpgSourceData } from '../catalog/epgEngine.js';
import { addEpgSource, listEpgSources, setEpgSourceEnabled, removeEpgSource, resetEpgSources } from '../catalog/epgSources.js';
import { refreshAllEpgSources } from '../catalog/epgScheduler.js';
import { onEpgProgress } from '../catalog/epgProgress.js';
import { lunaCall } from '../net/luna.js';
import qrcode from 'qrcode-generator';
import { getEpgMappings, setEpgMapping, removeEpgMapping, resetEpgMappings } from '../catalog/epgMatch.js';

export class SettingsScreen extends Screen {
  constructor() {
    super();
    this.section = 'settings';
    this.el.className = 'screen list-screen no-scroll';
    this.listEl = h('div', { class: 'settings-list scroll-y nav-group' });
    this.el.appendChild(h('header', { class: 'page-header' }, [
      h('div', { class: 'page-heading' }, [h('h1', { class: 'page-title' }, 'Настройки')]),
    ]));
    this.el.appendChild(this.listEl);
  }

  mount() {
    this.render();
  }

  onShow() {
    this.render();
  }

  /** A row showing a value; OK runs `onSelect`. */
  row(id, label, value, onSelect, hint) {
    return h('div', { class: 'setting-row focusable', dataset: { id }, onSelect }, [
      h('div', { class: 'setting-text' }, [
        h('span', { class: 'setting-label' }, label),
        hint ? h('span', { class: 'setting-hint' }, hint) : null,
      ]),
      h('span', { class: 'setting-value' }, value),
    ]);
  }

  /** An on/off row for a boolean setting. */
  toggle(key, label, hint) {
    const on = !!getSettings()[key];
    return this.row(key, label, on ? 'On' : 'Off', () => {
      updateSettings({ [key]: !getSettings()[key] });
      this.render();
    }, hint);
  }

  /** A row that picks one of several values. */
  picker(key, label, options, hint) {
    const current = getSettings()[key];
    const opt = options.find((o) => o.value === current);
    return this.row(key, label, opt ? opt.label : String(current), async () => {
      const v = await chooseOption({ title: label, options, selected: current });
      if (v === undefined) return;
      // main.js applies cache-related changes (onSettingsChange).
      updateSettings({ [key]: v });
      setTimeout(() => this.render(), 50);
    }, hint);
  }

  /** Shows independent real-time progress rows for every enabled EPG source. */
  showEpgProgress() {
    const list = h('div', { class: 'epg-import-sources scroll-y' });
    const rows = Object.create(null);
    const stages = {
      connect: 'Подключение',
      download: 'Загрузка',
      decompress: 'Распаковка GZIP / ZIP',
      parse: 'Обработка XMLTV',
      storage: 'Сохранение',
      complete: 'Готово',
      error: 'Ошибка',
    };

    const makeRow = (id, name) => {
      const title = h('div', { class: 'epg-source-progress-name' }, name || 'Источник EPG');
      const stage = h('div', { class: 'epg-source-progress-stage' }, 'Ожидание запуска');
      const track = h('div', { class: 'epg-import-track' }, [
        h('div', { class: 'epg-import-fill' }),
      ]);
      const fill = track.firstChild;
      const details = h('div', { class: 'epg-source-progress-details' }, 'Ожидание загрузки…');
      const item = h('div', { class: 'epg-source-progress' }, [title, stage, track, details]);
      list.appendChild(item);
      const row = { item, title, stage, track, fill, details, previousLoaded: 0, previousAt: Date.now(), speed: 0 };
      rows[id] = row;
      return row;
    };

    listEpgSources().filter((source) => source.enabled !== false).forEach((source) => {
      makeRow(source.id, source.name);
    });
    const panel = h('div', { class: 'dialog-panel epg-import-panel' }, [
      h('h2', { class: 'dialog-title' }, 'Обновление телепрограммы'),
      list,
    ]);

    const unsubscribe = onEpgProgress((progress) => {
      const row = rows[progress.sourceId] || makeRow(progress.sourceId, progress.name);
      row.title.textContent = progress.name || 'Источник EPG';
      row.stage.textContent = stages[progress.stage] || 'Обработка';

      if (progress.stage === 'download' || progress.stage === 'decompress') {
        const loaded = progress.loadedBytes || 0;
        const now = Date.now();
        const elapsed = Math.max(1, now - row.previousAt);
        if (loaded >= row.previousLoaded) row.speed = (loaded - row.previousLoaded) * 1000 / elapsed;
        row.previousLoaded = loaded;
        row.previousAt = now;
        const total = progress.totalBytes || 0;
        const percent = total > 0 ? Math.min(100, loaded / total * 100) : 0;
        row.fill.style.width = total > 0 ? percent.toFixed(1) + '%' : '35%';
        if (!total) row.track.classList.add('indeterminate');
        else row.track.classList.remove('indeterminate');
        const size = (loaded / 1048576).toFixed(1) + ' МБ';
        const rate = row.speed >= 1048576 ? (row.speed / 1048576).toFixed(2) + ' МБ/с' : (row.speed / 1024).toFixed(0) + ' КБ/с';
        const remaining = total > loaded && row.speed > 0 ? ' · осталось около ' + Math.ceil((total - loaded) / row.speed) + ' с' : '';
        row.details.textContent = total > 0
          ? percent.toFixed(1) + '% · ' + size + ' / ' + (total / 1048576).toFixed(1) + ' МБ · ' + rate + remaining
          : size + ' загружено · ' + rate;
      } else if (progress.stage === 'storage' || progress.stage === 'complete') {
        row.track.classList.remove('indeterminate');
        if (progress.stage === 'complete') row.fill.style.width = '100%';
        row.details.textContent = progress.stage === 'complete'
          ? 'Загрузка и сохранение завершены.'
          : 'Сохранение порциями, интерфейс доступен.';
        if (progress.channels || progress.programmes) {
          row.details.textContent += ' Каналов: ' + (progress.channels || 0) + ' · программ: ' + (progress.programmes || 0);
        }
      } else if (progress.stage === 'error') {
        row.item.classList.add('has-error');
        row.details.textContent = progress.error || 'Не удалось обновить источник.';
      } else if (progress.stage === 'parse') {
        row.details.textContent = 'Проверка целостности и разбор XMLTV…';
      } else {
        row.details.textContent = 'Ожидание ответа сервера…';
      }
    });

    const close = openModal(panel, { onDismiss: unsubscribe });
    return () => { unsubscribe(); close(); };
  }

  /** Add a user-managed XMLTV URL. */
  async addManualEpgSource() {
    const url = await promptText({ title: 'Адрес XMLTV (URL)', placeholder: 'https://example.com/epg.xml или .gz', type: 'url', confirm: 'Далее' });
    if (url === undefined) return;
    const name = await promptText({ title: 'Название источника', placeholder: 'Например, Основная телепрограмма', confirm: 'Добавить' });
    if (name === undefined) return;
    try {
      const source = addEpgSource(name, url);
      toast('Источник добавлен: ' + source.name);
      this.render();
      const refreshNow = await confirmDialog({ title: 'Загрузить телепрограмму сейчас?', message: source.url, confirm: 'Загрузить', cancel: 'Позже' });
      if (refreshNow) {
        toast('Загружаю EPG…');
        const closeProgress = this.showEpgProgress();
        try {
          await refreshEpgSource(source.id);
          await refreshCatalogEpgMatches();
          toast('Телепрограмма загружена');
        } catch (error) {
          toast('Ошибка EPG: ' + (error.message || error), 'error');
        } finally {
          closeProgress();
        }
      }
    } catch (error) {
      toast(error.message || String(error), 'error');
    }
    this.render();
  }

  /** Manage one configured source without disturbing other playlists/sources. */
  async manageEpgSources() {
    const statuses = await getEpgStatus();
    if (!statuses.length) {
      toast('Источников EPG пока нет');
      return;
    }
    const selectedId = await chooseOption({
      title: 'Источники телепрограммы',
      options: statuses.map((source) => ({
        label: source.name,
        value: source.id,
        hint: (source.kind === 'manual' ? 'Ручной' : 'Из плейлиста')
          + (source.enabled === false ? ' · выключен' : ' · включён')
          + (source.hasData ? ' · данные загружены' : ' · нет данных'),
      })),
    });
    if (!selectedId) return;
    const source = statuses.find((item) => item.id === selectedId);
    if (!source) return;
    const action = await chooseOption({
      title: source.name,
      options: [
        { label: source.enabled === false ? 'Включить источник' : 'Отключить источник', value: 'toggle' },
        { label: 'Обновить этот источник', value: 'refresh' },
        { label: 'Показать подробности', value: 'details' },
        { label: 'Удалить источник', value: 'delete' },
      ],
    });
    if (!action) return;
    if (action === 'toggle') {
      setEpgSourceEnabled(source.id, source.enabled === false);
      toast(source.enabled === false ? 'Источник включён' : 'Источник отключён');
    } else if (action === 'refresh') {
      if (source.enabled === false) {
        toast('Сначала включите источник', 'error');
      } else {
        toast('Обновляю ' + source.name + '…');
        try {
          await refreshEpgSource(source.id);
          await refreshCatalogEpgMatches();
          toast('Источник обновлён');
        } catch (error) {
          toast('Ошибка EPG: ' + (error.message || error), 'error');
        }
      }
    } else if (action === 'details') {
      const updated = source.updatedAt ? new Date(source.updatedAt).toLocaleString() : 'ещё не обновлялся';
      const message = source.url + '\n\n' + (source.hasData
        ? source.channels + ' каналов · ' + source.programmes + ' передач'
        : 'Данные ещё не загружены') + '\nПоследнее обновление: ' + updated + (source.lastError ? '\nПоследняя ошибка: ' + source.lastError : '');
      let close = null;
      const panel = h('div', { class: 'dialog-panel' }, [
        h('h2', { class: 'dialog-title' }, source.name),
        h('p', { class: 'settings-note' }, message),
        h('div', { class: 'dialog-actions' }, [
          h('div', { class: 'button focusable', 'data-autofocus': true, onSelect: () => close() }, 'Закрыть'),
        ]),
      ]);
      close = openModal(panel);
    } else if (action === 'delete') {
      const ok = await confirmDialog({
        title: 'Удалить источник EPG?',
        message: source.name + '\n' + source.url + '\nЗагруженные данные этого источника также будут удалены.',
        confirm: 'Удалить', cancel: 'Отмена', safe: true,
      });
      if (ok) {
        removeEpgSource(source.id);
        await removeEpgSourceData(source.id);
        await refreshCatalogEpgMatches();
        toast('Источник и его данные удалены');
      }
    }
    this.render();
  }

  /** Search and edit one explicit M3U → XMLTV channel mapping. */
  async editEpgMapping() {
    if (!catalog.channels.length) {
      toast('Сначала загрузите M3U-плейлист', 'error');
      return;
    }
    const channels = catalog.channels.slice();
    const selectedKey = await pickBySearch({
      title: 'Выберите канал из плейлиста',
      search: async (query) => {
        const q = query.toLowerCase();
        return channels.filter((channel) => {
          const haystack = [channel.n, channel.t, channel.g].join(' ').toLowerCase();
          return haystack.indexOf(q) >= 0;
        }).slice(0, 80).map((channel) => {
          const match = catalog.epgMatches && catalog.epgMatches[channel.k];
          return {
            label: channel.n,
            value: channel.k,
            hint: match
              ? 'EPG: ' + (match.names[0] || match.channelId) + (match.method === 'manual' ? ' · вручную' : ' · автоматически')
              : (channel.t ? 'tvg-id: ' + channel.t : 'Нет сопоставления'),
          };
        });
      },
    });
    if (!selectedKey) return;
    const channel = channels.find((item) => item.k === selectedKey);
    if (!channel) return;

    const mappings = getEpgMappings();
    const currentManual = mappings[selectedKey];
    if (currentManual) {
      const action = await chooseOption({
        title: 'Ручное сопоставление: ' + channel.n,
        selected: 'change',
        options: [
          { label: 'Изменить XMLTV-канал', value: 'change' },
          { label: 'Сбросить и использовать автоматический поиск', value: 'reset' },
        ],
      });
      if (!action) return;
      if (action === 'reset') {
        removeEpgMapping(selectedKey);
        await refreshCatalogEpgMatches();
        toast('Ручное сопоставление сброшено');
        this.render();
        return;
      }
    }

    let epgChannels;
    try {
      epgChannels = await getEpgChannelList();
    } catch (error) {
      toast('Не удалось прочитать список XMLTV: ' + (error.message || error), 'error');
      return;
    }
    const unique = new Map();
    epgChannels.forEach((item) => {
      if (!item || !item.channelId) return;
      let entry = unique.get(item.channelId);
      if (!entry) {
        entry = { channelId: item.channelId, names: [], icon: item.icon || '' };
        unique.set(item.channelId, entry);
      }
      (item.names || []).forEach((name) => {
        if (name && entry.names.indexOf(name) < 0) entry.names.push(name);
      });
      if (!entry.icon && item.icon) entry.icon = item.icon;
    });
    const candidates = Array.from(unique.values());
    if (!candidates.length) {
      toast('Нет загруженных XMLTV-каналов. Сначала обновите телепрограмму.', 'error');
      return;
    }

    const selectedEpg = await pickBySearch({
      title: 'Найдите канал в XMLTV',
      search: async (query) => {
        const q = query.toLowerCase();
        return candidates.filter((item) => {
          return item.channelId.toLowerCase().indexOf(q) >= 0
            || item.names.some((name) => name.toLowerCase().indexOf(q) >= 0);
        }).slice(0, 100).map((item) => ({
          label: item.names[0] || item.channelId,
          value: item.channelId,
          hint: item.channelId,
        }));
      },
    });
    if (!selectedEpg) return;
    setEpgMapping(selectedKey, selectedEpg);
    await refreshCatalogEpgMatches();
    toast('Сопоставление сохранено: ' + channel.n);
    this.render();
  }

  /** Opens the local setup page for a phone on the same Wi-Fi network. */
  async openPhoneSetup() {
    let started;
    try {
      started = await lunaCall('startSetupServer', {}, 10000);
    } catch (error) {
      toast('Не удалось запустить настройку с телефона: ' + (error.message || error), 'error');
      return;
    }
    if (!started || started.returnValue === false) {
      toast(started && started.errorText ? started.errorText : 'Не удалось запустить сервер настройки', 'error');
      return;
    }
    const ip = (started.addresses || []).filter((value) => value && value.indexOf(':') < 0)[0];
    if (!ip) {
      await lunaCall('stopSetupServer', {}).catch(() => {});
      toast('Не удалось определить IP-адрес телевизора', 'error');
      return;
    }

    const address = 'http://' + ip + ':' + started.port + '/?token=' + encodeURIComponent(started.token);
    let qrImage = null;
    try {
      const qr = qrcode(0, 'M');
      qr.addData(address);
      qr.make();
      qrImage = h('img', { class: 'phone-setup-qr', src: qr.createDataURL(5, 4), alt: 'QR-код настройки с телефона' });
    } catch (error) {
      console.warn('Could not create setup QR code', error);
    }

    let close = null;
    let polling = false;
    const status = h('p', { class: 'phone-setup-status' }, 'Сервер Respos доступен в локальной сети.');
    const stop = () => {
      // Closing this dialog must not revoke the QR token or stop the LAN
      // service. The phone connection remains available until explicitly reset.
    };
    const panel = h('div', { class: 'dialog-panel phone-setup-panel' }, [
      h('h2', { class: 'dialog-title' }, 'Настройка Respos с телефона'),
      h('p', { class: 'settings-note' }, 'Подключи телефон к той же Wi-Fi сети, что и телевизор, и отсканируй QR-код.'),
      qrImage || h('p', { class: 'settings-note' }, 'QR-код недоступен. Открой адрес вручную:'),
      h('p', { class: 'phone-setup-url' }, address),
      status,
      h('p', { class: 'settings-note' }, 'После сканирования QR-кода управление останется доступным, даже если закрыть это окно. Доступ действует, пока ты не сбросишь подключение.'),
      h('div', { class: 'dialog-actions' }, [
        h('div', { class: 'button primary focusable', 'data-autofocus': true, onSelect: () => { stop(); close(); } }, 'Готово'),
      ]),
    ]);
    close = openModal(panel, { onDismiss: stop });

    const publish = () => lunaCall('publishSetupState', {
      sources: listSources(),
      active: activeSource() ? activeSource().id : '',
      epgSources: listEpgSources(),
    }, 10000);

    const applyAction = async (action) => {
      if (action.type === 'addPlaylist') {
        const source = addSource(action.name, normaliseUrl(action.url));
        if (activeSource() && activeSource().id === source.id) {
          await reloadActive();
          await refresh(source.id);
        }
      } else if (action.type === 'updatePlaylist') {
        const existing = listSources().find((item) => item.id === action.id);
        if (!existing) throw new Error('Плейлист уже удалён.');
        updateSource(action.id, { name: action.name, url: normaliseUrl(action.url) });
        if (activeSource() && activeSource().id === action.id) await refresh(action.id);
      } else if (action.type === 'removePlaylist') {
        const current = activeSource();
        removeSource(action.id);
        forgetSource(action.id);
        await deleteCatalog(action.id);
        if (current && current.id === action.id) await reloadActive();
      } else if (action.type === 'setActivePlaylist') {
        setActiveSource(action.id);
        await reloadActive();
      } else if (action.type === 'addEpg') {
        const source = addEpgSource(action.name, action.url);
        await refreshEpgSource(source.id);
        await refreshCatalogEpgMatches();
      } else if (action.type === 'toggleEpg') {
        setEpgSourceEnabled(action.id, action.enabled);
      } else if (action.type === 'removeEpg') {
        removeEpgSource(action.id);
        await removeEpgSourceData(action.id);
        await refreshCatalogEpgMatches();
      } else {
        throw new Error('Неизвестная операция.');
      }
      // Phone-side edits must be reflected by the running TV app immediately.
      // Rebuild EPG matches after every playlist/EPG change and redraw the
      // currently visible screen without requiring a TV restart.
      await refreshCatalogEpgMatches();
      this.render();
    };

    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        const result = await lunaCall('takeSetupActions', {}, 10000);
        const actions = result && result.actions ? result.actions : [];
        for (const action of actions) {
          try {
            await applyAction(action);
            await lunaCall('completeSetupAction', { id: action.id, ok: true, message: 'Изменения сохранены на телевизоре.' }, 5000);
            status.textContent = 'Изменения с телефона сохранены.';
          } catch (error) {
            await lunaCall('completeSetupAction', { id: action.id, ok: false, message: error.message || String(error) }, 5000).catch(() => {});
            status.textContent = 'Ошибка: ' + (error.message || error);
          }
        }
        await publish();
      } catch (error) {
        status.textContent = 'Связь с сервисом телевизора потеряна: ' + (error.message || error);
      } finally {
        polling = false;
      }
    };

    try {
      await publish();
      if (!this.phoneSetupPollTimer) this.phoneSetupPollTimer = setInterval(poll, 1200);
      poll();
    } catch (error) {
      status.textContent = 'Не удалось подготовить список источников: ' + (error.message || error);
    }
  }

  render() {
    const focused = this.listEl.querySelector('.focused');
    const focusedId = focused ? focused.dataset.id : null;
    const scroll = this.listEl.scrollTop;
    const s = getSettings();
    const logos = logoStats();
    const items = [];
    const section = (title) => items.push(h('h2', { class: 'settings-section' }, title));

    section('Настройка с телефона');
    items.push(this.row('phoneSetup', 'Открыть управление с телефона', 'QR-код', () => this.openPhoneSetup(),
      'Добавление и изменение M3U-плейлистов и источников EPG через браузер смартфона'));
    items.push(this.row('phoneSetupReset', 'Сбросить подключение телефона', 'Отозвать доступ', async () => {
      const ok = await confirmDialog({
        title: 'Сбросить подключение телефона?',
        message: 'Текущий QR-код и сохранённый доступ перестанут работать. Для нового подключения потребуется снова открыть QR-код на телевизоре.',
        confirm: 'Сбросить',
        cancel: 'Отмена',
        safe: true,
      });
      if (!ok) return;
      try {
        await lunaCall('stopSetupServer', {}, 5000);
        if (this.phoneSetupPollTimer) {
          clearInterval(this.phoneSetupPollTimer);
          this.phoneSetupPollTimer = null;
        }
        toast('Доступ телефона отозван');
      } catch (error) {
        toast('Не удалось сбросить подключение: ' + (error.message || error), 'error');
      }
      this.render();
    }, 'Отключить ранее подключённые телефоны и создать новый QR-код при следующем запуске'));

    section('Список каналов');
    items.push(this.picker('refresh', 'Обновлять список', Object.keys(REFRESH_POLICIES).map((k) => ({ label: REFRESH_POLICIES[k].label, value: k }))));
    items.push(this.row('refreshNow', 'Обновить сейчас', catalog.source ? catalog.source.name : '', async () => {
      if (!catalog.source) return;
      toast('Обновление…');
      try {
        const r = await refresh(catalog.source.id);
        toast(`Список каналов обновлён: ${plural(r.count)}`);
      } catch (e) {
        toast(`Не удалось обновить: ${e.message}`, 'error');
      }
      this.render();
    }));

    section('Телепрограмма (EPG)');
    items.push(this.picker('epgRefresh', 'Обновлять телепрограмму', Object.keys(REFRESH_POLICIES).map((k) => ({ label: REFRESH_POLICIES[k].label, value: k }))));
    items.push(this.row('epgRefreshNow', 'Обновить телепрограмму сейчас', 'Все включённые источники', async () => {
      toast('Обновление телепрограммы…');
      const closeProgress = this.showEpgProgress();
      let results;
      try {
        results = await refreshAllEpgSources();
        await refreshCatalogEpgMatches();
      } finally {
        closeProgress();
      }
      const ok = results.filter((item) => item.ok).length;
      const failed = results.length - ok;
      toast(failed ? `EPG обновлено: ${ok}, ошибок: ${failed}` : `EPG обновлено: ${ok}` , failed ? 'error' : '');
      this.render();
    }));
    const epgMatchedCount = Object.keys(catalog.epgMatches || {}).length;
    items.push(this.row('epgMapping', 'Сопоставление каналов EPG', epgMatchedCount + ' / ' + catalog.channels.length, () => this.editEpgMapping(),
      'OK — настроить вручную или исправить автоматическое сопоставление'));
    items.push(this.row('epgSources', 'Источники телепрограммы', listEpgSources().length + ' · управление', () => this.manageEpgSources(),
      'Добавить URL XMLTV, включить, отключить, обновить или удалить источник'));
    items.push(this.row('epgAddSource', 'Добавить источник EPG', 'XMLTV URL', () => this.addManualEpgSource()));

    section('Скрытие каналов');
    items.push(this.toggle('hideGeo', 'Каналы с региональными ограничениями', 'Доступны только в отдельных странах'));
    items.push(this.toggle('hidePartTime', 'Каналы с ограниченным временем вещания', 'Не вещают круглосуточно'));
    items.push(this.toggle('hideHeaders', 'Каналы, требующие специальных заголовков', 'Поток требует заголовки запроса, которые плеер телевизора не может передать'));
    items.push(this.toggle('hideFailed', 'Каналы, которые не запустились', `Отмечено: ${plural(failedCount())}`));

    section('Воспроизведение');
    items.push(this.picker('tuneTimeout', 'Прекратить попытки запуска через', TUNE_TIMEOUTS.map((n) => ({ label: `${n} секунд`, value: n }))));
    items.push(this.picker('startWith', 'При запуске открывать', Object.keys(START_MODES).map((k) => ({ label: START_MODES[k], value: k }))));

    section('Хранилище');
    items.push(h('p', { class: 'settings-note' }, 'Здесь перечислены данные Respos на телевизоре. Видео не сохраняется.'));
    items.push(this.row('catalogs', 'Сохранённые списки каналов', `${formatBytes(catalogBytes())} · ${plural(catalogCount(), 'list')}`, async () => {
      const ok = await confirmDialog({
        title: 'Delete stored channel lists?',
        message: 'The list on screen keeps working; it will be downloaded again the next time the app starts.',
        confirm: 'Delete',
        safe: true,
      });
      if (!ok) return;
      await clearCatalogs();
      toast('Сохранённые списки каналов удалены');
      this.render();
    }, 'Kept so the app opens instantly and works when a refresh fails. OK to delete.'));
    items.push(this.toggle('logos', 'Логотипы каналов', 'Выкл.: показываются инициалы, логотипы не загружаются и не сохраняются'));
    items.push(this.picker('logoBudgetMB', 'Размер кэша логотипов', LOGO_BUDGETS_MB.map((n) => ({ label: n === 0 ? 'Не сохранять (только в памяти)' : `${n} МБ`, value: n })),
      'Logos are shrunk to a few KB each before they are stored'));
    items.push(this.row('logoClear', 'Stored logos', `${formatBytes(logos.storedBytes)} of ${formatBytes(logos.budgetBytes)}`, async () => {
      await clearLogoCache();
      toast('Кэш логотипов очищен');
      this.render();
    }, 'OK to delete'));
    items.push(this.row('recent', 'История просмотров', plural(recentCount()), async () => {
      clearRecent();
      clearFailed();
      toast('История просмотров очищена');
      this.render();
    }, 'OK to clear recent channels and failed-channel marks'));
    items.push(this.row('reset', 'Сбросить Respos', `${plural(favouriteCount(), 'favourite')}`, async () => {
      const ok = await confirmDialog({
        title: 'Reset everything?',
        message: 'Deletes all stored lists and logos, your playlists, favourites, history and settings. The app starts as if newly installed.',
        confirm: 'Reset',
        safe: true,
      });
      if (!ok) return;
      await clearCatalogs();
      await clearLogoCache();
      const epgSources = await getEpgStatus();
      await Promise.all(epgSources.map((source) => removeEpgSourceData(source.id)));
      resetEpgSources();
      resetEpgMappings();
      resetUserData();
      resetSources();
      resetSettings();
      window.location.reload();
    }, 'Erases everything Respos stores'));

    section('О приложении');
    items.push(this.row('about', 'О Respos', `Версия ${__APP_VERSION__}`, () => {
      let close = null;
      const panel = h('div', { class: 'dialog-panel about-panel' }, [
        aboutContent(),
        h('div', { class: 'dialog-actions' }, [
          h('div', { class: 'button focusable', 'data-autofocus': true, onSelect: () => close() }, 'Закрыть'),
        ]),
      ]);
      close = openModal(panel);
    }, 'Credits, licence and where channels come from'));
    // Links open a QR code (and, on the TV, the browser): see ui/linkDialog.js.
    items.push(this.row('github', 'Исходный код на GitHub', 'github.com/glebubu7/respos', () => showLink({
      title: 'Respos on GitHub',
      text: 'Source code, releases and issues.',
      url: PROJECT,
    })));
    items.push(this.row('upstream', 'Оригинальный проект ProsperoTV', 'github.com/blackbearreloaded', () => showLink({
      title: 'ProsperoTV',
      text: 'The PlayStation 5 IPTV client by blackbearreloaded that Respos is adapted from.',
      url: UPSTREAM,
    })));


    this.listEl.innerHTML = '';
    let toFocus = null;
    for (const el of items) {
      this.listEl.appendChild(el);
      if (focusedId && el.dataset && el.dataset.id === focusedId) toFocus = el;
    }
    this.listEl.scrollTop = scroll;
    if (toFocus) focus(toFocus);
  }

  onBack() {
    openSection('live');
    return true;
  }
}
