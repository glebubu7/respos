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
  catalog, catalogBytes, catalogCount, clearCatalogs, deleteCatalog, loadActive, notifyCatalogChange, refresh, refreshCatalogEpgMatches, reloadActive,
} from '../catalog/catalog.js';
import { activeSource, addSource, listSources, normaliseUrl, removeSource, resetSources, setActiveSource, updateSource } from '../catalog/sources.js';
import {
  clearFailed, clearRecent, failedCount, favouriteCount, forgetSource, recentCount, resetUserData,
} from '../userdata.js';
import { clearLogoCache, logoStats } from '../cache/logoCache.js';
import { refreshChannelIcons } from '../catalog/channelIcons.js';
import { addIconSource, listIconSources, removeIconSource } from '../catalog/iconSources.js';
import {
  chooseOption, confirmDialog, openModal, pickBySearch, promptText, toast,
} from '../ui/overlay.js';
import { formatBytes, plural } from '../util/format.js';
import { openSection } from '../ui/navigate.js';
import {
  PROJECT, UPSTREAM, aboutContent,
} from './about.js';
import { showLink } from '../ui/linkDialog.js';
import { getEpgChannelList, getEpgStatus, refreshEpgSource, removeEpgSourceData, onEpgProgress } from '../catalog/epgEngine.js';
import { getEpgPwDirectoryInfo } from '../catalog/epgPw.js';
import { addEpgSource, listEpgSources, setEpgSourceEnabled, removeEpgSource, resetEpgSources } from '../catalog/epgSources.js';
import { lunaCall } from '../net/luna.js';
import qrcode from 'qrcode-generator';
import { getEpgMappings, setEpgMapping, removeEpgMapping, resetEpgMappings } from '../catalog/epgMatch.js';

export class SettingsScreen extends Screen {
  constructor() {
    super();
    this.section = 'settings';
    this.el.className = 'screen list-screen no-scroll';
    this.listEl = h('div', { class: 'settings-list scroll-y nav-group' });
    this.settingsLayout = h('div', { class: 'settings-layout' }, [this.listEl]);
    this.epgProgressState = null;
    this.epgStatusCache = [];
    this.epgStatusLoading = true;
    this.phoneSetupStatus = h('span', { class: 'phone-setup-inline-status' }, 'Подключение…');
    this.phoneSetupQr = h('div', { class: 'phone-setup-inline' }, [this.phoneSetupStatus]);
    this.phoneSetupAside = h('aside', { class: 'phone-setup-aside' }, [
      h('h2', { class: 'phone-setup-aside-title' }, 'Управление с телефона'),
      h('p', { class: 'phone-setup-aside-hint' }, 'Отсканируйте QR-код телефоном, чтобы управлять Respos и настраивать источники.'),
      this.phoneSetupQr,
    ]);
    onEpgProgress((sourceId, progress) => {
      this.epgProgressState = progress;
      if (this.section === 'settings') this.render();
    });
    this.loadEpgStatus();
    this.el.appendChild(h('header', { class: 'page-header settings-header' }, [
      h('div', { class: 'page-heading' }, [h('h1', { class: 'page-title' }, 'Настройки')]),
    ]));
    this.el.appendChild(this.settingsLayout);
    this.settingsLayout.appendChild(this.phoneSetupAside);
  }

  mount() {
    this.render();
    this.openPhoneSetup();
  }

  async loadEpgStatus() {
    try {
      this.epgStatusCache = await getEpgStatus();
    } catch (error) {
      this.epgStatusCache = [];
    }
    this.epgStatusLoading = false;
    if (this.section === 'settings') this.render();
  }

  async refreshProgramGuide() {
    const enabled = this.epgStatusCache.filter((source) => source.enabled !== false);
    if (!enabled.length) {
      toast('Нет включённых источников телепрограммы', 'error');
      return;
    }
    toast('Загружаю телепрограмму из сети…');
    try {
      const results = [];
      for (const source of enabled) {
        try {
          const result = await refreshEpgSource(source.id);
          results.push({ source, result, ok: true });
        } catch (error) {
          results.push({ source, ok: false, error: error.message || String(error) });
        }
      }
      await refreshCatalogEpgMatches();
      await this.loadEpgStatus();
      const ok = results.filter((item) => item.ok);
      const failed = results.filter((item) => !item.ok);
      if (ok.length) {
        const channels = ok.reduce((sum, item) => sum + Number(item.result.channels || 0), 0);
        const programmes = ok.reduce((sum, item) => sum + Number(item.result.programmes || 0), 0);
        toast('Телепрограмма загружена: ' + channels + ' каналов, ' + programmes + ' передач');
      }
      if (failed.length) toast('Ошибка загрузки: ' + failed.map((item) => item.source.name + ' — ' + item.error).join('; '), 'error');
    } catch (error) {
      toast('Не удалось обновить телепрограмму: ' + (error.message || error), 'error');
    }
    this.render();
  }

  async testRuntimeOverwrite() {
    const key = 'diagnostics.overwrite-test';
    const first = JSON.stringify({ probe: 'first', version: 1 });
    const second = JSON.stringify({ probe: 'second', version: 2 });
    try {
      const one = await lunaCall('runtimeDataWrite', { key, value: first }, 20000);
      if (!one || one.returnValue !== true) throw new Error('Первая запись не выполнена');
      const two = await lunaCall('runtimeDataWrite', { key, value: second }, 20000);
      if (!two || two.returnValue !== true) throw new Error('Повторная запись не выполнена');
      const read = await lunaCall('runtimeDataRead', { key }, 12000);
      const passed = !!read && read.returnValue === true && read.value === second;
      let cleanup = false;
      try {
        const removed = await lunaCall('runtimeDataDelete', { key }, 12000);
        cleanup = !!removed && removed.returnValue === true;
      } catch (e) { /* Keep the single fixed probe file; the next test overwrites it. */ }
      if (!passed) throw new Error('После второй записи прочиталось не новое содержимое');
      toast(cleanup
        ? 'Тест пройден: файл перезаписан, проверен и удалён'
        : 'Тест пройден: перезапись работает; тестовый файл остался в /tmp');
    } catch (error) {
      toast('Тест перезаписи не пройден: ' + (error.message || error), 'error');
    }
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
      if (key === 'epgProvider') {
        try {
          await refreshCatalogEpgMatches();
          toast(v === 'nexus' ? 'Включён IPTV Nexus: новый справочник и API' : 'Включён старый epg.pw: старый справочник и API');
        } catch (error) {
          toast('Не удалось переключить справочник: ' + (error.message || error), 'error');
        }
      }
      setTimeout(() => this.render(), 50);
    }, hint);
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
        try {
          await refreshEpgSource(source.id);
          await refreshCatalogEpgMatches();
          toast('Телепрограмма загружена');
        } catch (error) {
          toast('Ошибка EPG: ' + (error.message || error), 'error');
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

  /** Starts phone setup and keeps its QR visible in the settings header. */
  async openPhoneSetup() {
    if (this.phoneSetupStarting) return;
    this.phoneSetupStarting = true;
    // webOS 4 can briefly answer "Message not processed" while the helper
    // service is waking up after the app has resumed. Retry setup calls.
    const setupCall = async (method, params, timeout) => {
      let lastError;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await lunaCall(method, params || {}, timeout || 10000);
          if (!result || result.returnValue === false) {
            throw new Error(result && result.errorText || 'Служба настройки не обработала запрос');
          }
          return result;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700));
        }
      }
      throw lastError;
    };
    try {
      const started = await setupCall('startSetupServer', {}, 15000);
      const ip = (started.addresses || []).filter((value) => value && value.indexOf(':') < 0)[0];
      if (!ip) throw new Error('Не удалось определить IP-адрес телевизора');
      const address = 'http://' + ip + ':' + started.port + '/?token=' + encodeURIComponent(started.token);
      const qr = qrcode(0, 'M');
      qr.addData(address);
      qr.make();
      const image = h('img', { class: 'phone-setup-inline-qr', src: qr.createDataURL(4, 2), alt: 'QR-код управления Respos с телефона' });
      this.phoneSetupQr.innerHTML = '';
      this.phoneSetupQr.appendChild(image);
      this.phoneSetupQr.appendChild(this.phoneSetupStatus);
      this.phoneSetupStatus.textContent = 'QR-код готов. Телефон должен быть в той же сети Wi-Fi.';
      this.phoneSetupQr.appendChild(h('div', { class: 'phone-setup-inline-copy' }, [
        h('strong', {}, 'Откройте камеру телефона'),
        h('span', {}, 'Подключите телефон к той же сети Wi-Fi и отсканируйте QR-код.'),
      ]));
      const publish = () => setupCall('publishSetupState', {
        sources: listSources(),
        iconSources: listIconSources(),
        active: activeSource() ? activeSource().id : '',
      }, 10000);
      const applyAction = async (action) => {
        if (action.type === 'addPlaylist') {
          const source = addSource(action.name, normaliseUrl(action.url));
          if (activeSource() && activeSource().id === source.id) { await reloadActive(); await refresh(source.id); }
        } else if (action.type === 'updatePlaylist') {
          const existing = listSources().find((item) => item.id === action.id);
          if (!existing) throw new Error('Плейлист уже удалён.');
          updateSource(action.id, { name: action.name, url: normaliseUrl(action.url) });
          if (activeSource() && activeSource().id === action.id) await refresh(action.id);
        } else if (action.type === 'removePlaylist') {
          const current = activeSource();
          removeSource(action.id); forgetSource(action.id); await deleteCatalog(action.id);
          if (current && current.id === action.id) await reloadActive();
        } else if (action.type === 'setActivePlaylist') {
          setActiveSource(action.id); await reloadActive();
        } else if (action.type === 'addIconSource') {
          addIconSource(action.name, action.url);
          await refreshChannelIcons(catalog.channels, true);
          notifyCatalogChange();
        } else if (action.type === 'removeIconSource') {
          removeIconSource(action.id);
          await refreshChannelIcons(catalog.channels, true);
          notifyCatalogChange();
        } else throw new Error('Неизвестная операция.');
        await refreshCatalogEpgMatches();
        this.render();
      };
      const poll = async () => {
        if (this.phoneSetupPolling) return;
        this.phoneSetupPolling = true;
        try {
          const result = await lunaCall('takeSetupActions', {}, 10000);
          for (const action of (result && result.actions) || []) {
            try {
              await applyAction(action);
              await lunaCall('completeSetupAction', { id: action.id, ok: true, message: 'Изменения сохранены на телевизоре.' }, 5000);
              this.phoneSetupStatus.textContent = 'Изменения с телефона сохранены.';
            } catch (error) {
              await lunaCall('completeSetupAction', { id: action.id, ok: false, message: error.message || String(error) }, 5000).catch(() => {});
              this.phoneSetupStatus.textContent = 'Ошибка: ' + (error.message || error);
            }
          }
          await publish();
        } catch (error) {
          this.phoneSetupStatus.textContent = 'Связь с телефоном потеряна';
        } finally { this.phoneSetupPolling = false; }
      };
      await publish();
      if (!this.phoneSetupPollTimer) this.phoneSetupPollTimer = setInterval(poll, 1200);
      poll();
    } catch (error) {
      this.phoneSetupStatus.textContent = 'QR недоступен: ' + (error.message || error);
    } finally { this.phoneSetupStarting = false; }
  }

  async manageIconSources() {
    const sources = listIconSources();
    const selected = await chooseOption({
      title: 'Источники логотипов',
      options: sources.map((source) => ({
        label: source.name,
        value: source.id,
        hint: source.url + (source.builtin ? ' · встроенный' : ''),
      })).concat([{ label: 'Добавить ссылку', value: '__add__' }]),
    });
    if (selected === '__add__') {
      const url = await promptText({ title: 'Ссылка на XMLTV / список логотипов', placeholder: 'https://example.com/epg.xml или .gz', type: 'url', confirm: 'Далее' });
      if (url === undefined) return;
      const name = await promptText({ title: 'Название источника', placeholder: 'Например, Мои логотипы', confirm: 'Добавить' });
      if (name === undefined) return;
      try {
        addIconSource(name, url);
        toast('Источник логотипов добавлен');
        const result = await refreshChannelIcons(catalog.channels, true);
        notifyCatalogChange();
        toast('Логотипы обновлены: ' + result.channels + ' каналов');
      } catch (error) { toast(error.message || String(error), 'error'); }
    } else if (selected) {
      const source = sources.find((item) => item.id === selected);
      if (!source) return;
      const ok = await confirmDialog({ title: 'Удалить источник логотипов?', message: source.name + '\n' + source.url, confirm: 'Удалить', cancel: 'Отмена', safe: true });
      if (!ok) return;
      try {
        removeIconSource(source.id);
        await refreshChannelIcons(catalog.channels, true);
        notifyCatalogChange();
        toast('Источник удалён');
      } catch (error) { toast(error.message || String(error), 'error'); }
    }
    this.render();
  }

  render() {
    const focused = this.listEl.querySelector('.focused');
    const focusedId = focused ? focused.dataset.id : null;
    const scroll = this.listEl.scrollTop;
    const s = getSettings();
    const logos = logoStats();
    const items = [];
    const section = (title) => {
      items.push(h('h2', { class: 'settings-section' }, title));
    };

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
    const epgDirectory = getEpgPwDirectoryInfo();
    items.push(this.picker('epgProvider', 'Источник телепрограммы', [
      { label: 'Старый API (epg.pw)', value: 'epgPw' },
      { label: 'IPTV Nexus', value: 'nexus' },
    ], 'Справочник и API всегда переключаются вместе. Запрос выполняется только при выборе канала.'));
    const epgChannelCount = Object.keys(catalog.epgMatches || {}).length;
    const epgTotalChannels = catalog.channels.length;
    items.push(h('p', { class: 'settings-note' },
      'Источник: ' + epgDirectory.providerLabel + ' API · запрос программы только для выбранного канала. XMLTV не загружается. '
      + (epgDirectory.directoryLoaded ? 'Встроенный справочник загружен: ' + epgDirectory.directoryCount + ' записей. ' : 'Ошибка встроенного справочника ID. ')
      + 'Ответы API и рабочие данные EPG хранятся только во временной папке /tmp/respos-temp/ и исчезают после перезагрузки ТВ.'));
    items.push(this.row('epgMatches', 'Каналы с EPG ID', epgChannelCount + ' / ' + epgTotalChannels,
      () => this.render(), 'Сопоставление по уникальному названию с ID из справочника выбранного источника.'));
    
    section('Логотипы телеканалов');
    items.push(this.row('iconsRefresh', 'Обновить логотипы сейчас', 'EPG.ONE · только иконки', async () => {
      toast('Загружаю список логотипов…');
      try {
        const result = await refreshChannelIcons(catalog.channels, true);
        notifyCatalogChange();
        toast('Логотипы обновлены: ' + result.channels + ' каналов');
      } catch (error) { toast('Не удалось обновить логотипы: ' + (error.message || error), 'error'); }
      this.render();
    }, 'Из epg2.xml берутся только названия каналов и ссылки на логотипы. Телепрограмма не загружается в базу.'));
    items.push(this.row('iconsSources', 'Источники логотипов', String(listIconSources().length), () => this.manageIconSources(),
      'Добавляй и удаляй ссылки на XMLTV-списки, из которых берутся только логотипы каналов'));

    section('Скрытие каналов');
    items.push(this.toggle('hideGeo', 'Каналы с региональными ограничениями', 'Доступны только в отдельных странах'));
    items.push(this.toggle('hidePartTime', 'Каналы с ограниченным временем вещания', 'Не вещают круглосуточно'));
    items.push(this.toggle('hideHeaders', 'Каналы, требующие специальных заголовков', 'Поток требует заголовки запроса, которые плеер телевизора не может передать'));
    items.push(this.toggle('hideFailed', 'Каналы, которые не запустились', `Отмечено: ${plural(failedCount())}`));

    section('Воспроизведение');
    items.push(this.picker('tuneTimeout', 'Прекратить попытки запуска через', TUNE_TIMEOUTS.map((n) => ({ label: `${n} секунд`, value: n }))));
    items.push(this.toggle('backupFailover', 'Резервные потоки из других плейлистов', 'При сбое искать этот канал в остальных сохранённых плейлистах. По умолчанию выключено.'));
    items.push(this.picker('backupDelay', 'Ждать перед поиском резервного потока', [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60].map((n) => ({ label: `${n} секунд`, value: n })), 'Задержка после исчерпания потоков текущего плейлиста.'));
    items.push(this.picker('startWith', 'При запуске открывать', Object.keys(START_MODES).map((k) => ({ label: START_MODES[k], value: k }))));

    section('Хранилище');
    items.push(this.row('runtime-overwrite-test', 'Проверить перезапись файла', 'Запустить', () => this.testRuntimeOverwrite(), 'Создаёт один тестовый файл в /tmp, записывает его повторно, читает и пытается удалить.'));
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
