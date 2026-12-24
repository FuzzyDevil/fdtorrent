(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const els = {
    views: {
      downloads: $('#view-downloads'),
      settings: $('#view-settings'),
    },
    navItems: $$('.nav-item'),
    btnStop: $('#btn-stop'),
    btnStart: $('#btn-start'),
    btnPause: $('#btn-pause'),
    btnAdd: $('#btn-add'),
    modePill: $('#mode-pill'),
    modeLabel: $('#mode-label'),
    totalDown: $('#total-down'),
    totalUp: $('#total-up'),
    activeCount: $('#active-count'),
    statusDownload: $('#status-download'),
    statusUpload: $('#status-upload'),
    statusActive: $('#status-active'),
    statusMode: $('#status-mode'),
    errorBanner: $('#error-banner'),
    loadingNote: $('#loading-note'),
    torrentList: $('#torrent-list'),
    emptyState: $('#empty-state'),
    settingsForm: $('#settings-form'),
    settingsDownloadDir: $('#setting-download-dir'),
    settingsCompletedDir: $('#setting-completed-dir'),
    settingsAutoMove: $('#setting-automove'),
    settingsSequential: $('#setting-sequential'),
    settingsError: $('#settings-error'),
    settingsSave: $('#settings-save'),
    settingsSaved: $('#settings-saved'),
    ruleMax: $('#rule-max'),
    ruleWeights: $('#rule-weights'),
    ruleUp: $('#rule-up'),
    addDialog: $('#add-dialog'),
    addForm: $('#add-form'),
    addError: $('#add-error'),
    addSubmit: $('#add-submit'),
    addCancel: $('#add-cancel'),
    addCancelX: $('#add-cancel-x'),
    magnetInput: $('#magnet-input'),
    torrentFile: $('#torrent-file'),
    filePickName: $('#file-pick-name'),
    deleteDialog: $('#delete-dialog'),
    deleteName: $('#delete-name'),
    deleteCancelX: $('#delete-cancel-x'),
    deleteTorrentOnly: $('#delete-torrent-only'),
    deleteWithFiles: $('#delete-with-files'),
    contextMenu: $('#context-menu'),
    contextVerify: $('#context-verify'),
    contextDelete: $('#context-delete'),
    dropOverlay: $('#drop-overlay'),
    toast: $('#toast'),
  };

  const state = {
    data: null,
    view: 'downloads',
    modeBusy: false,
    settingsDirty: false,
    deleteTarget: null,
    contextTarget: null,
    online: true,
    toastTimer: null,
    dragDepth: 0,
  };

  const STATUS_LABELS = {
    0: 'Остановлен',
    1: 'Проверка…',
    2: 'Проверка…',
    3: 'Ожидание',
    4: 'Скачивается',
    5: 'Завершено',
    6: 'Раздаётся',
  };

  function formatBytes(value, suffix = '') {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return suffix ? `0 Б/${suffix}` : '—';
    let current = number;
    const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let index = 0;
    while (current >= 1024 && index < units.length - 1) {
      current /= 1024;
      index += 1;
    }
    const digits = index === 0 ? 0 : current >= 100 ? 0 : 1;
    const formatted = current.toLocaleString('ru-RU', {
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
    return suffix ? `${formatted} ${units[index]}/${suffix}` : `${formatted} ${units[index]}`;
  }

  function formatSpeed(bytesPerSecond) {
    return formatBytes(bytesPerSecond, 'с');
  }

  function formatPercent(value) {
    const percent = Math.max(0, Math.min(100, Number(value) * 100));
    if (percent >= 100) return '100%';
    return `${percent.toLocaleString('ru-RU', { maximumFractionDigits: percent < 1 ? 2 : 1 })}%`;
  }

  function formatEta(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '—';
    const days = Math.floor(value / 86400);
    const hours = Math.floor((value % 86400) / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    if (days > 0) return `${days} д ${hours} ч`;
    if (hours > 0) return `${hours} ч ${minutes} мин`;
    if (minutes > 0) return `${minutes} мин`;
    return 'меньше минуты';
  }

  function formatRatio(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
  }

  function statusInfo(torrent, data) {
    if (Number(torrent.error) === 3) return { label: 'Ошибка', cls: 'status-error' };
    if ([1, 2].includes(Number(torrent.status))) {
      const progress = Math.round((Number(torrent.recheckProgress) || 0) * 100);
      return { label: progress > 0 ? `Проверка… ${progress}%` : 'Проверка…', cls: 'status-muted' };
    }
    if (torrent.complete) return { label: 'Скачан', cls: 'status-complete' };
    if (data.mode === 'stopped') return { label: 'Остановлен', cls: 'status-paused' };
    if (data.mode === 'paused') return { label: 'Пауза', cls: 'status-paused' };
    if (!torrent.active) return { label: 'В очереди', cls: 'status-muted' };
    if (Number(torrent.status) === 0) return { label: 'Запуск…', cls: 'status-muted' };
    return {
      label: STATUS_LABELS[Number(torrent.status)] || 'Ожидание',
      cls: Number(torrent.status) === 4 ? 'status-downloading' : Number(torrent.status) === 6 ? 'status-complete' : 'status-muted',
    };
  }

  function toast(message, isError = false) {
    window.clearTimeout(state.toastTimer);
    els.toast.textContent = message;
    els.toast.classList.toggle('error', isError);
    els.toast.classList.add('show');
    state.toastTimer = window.setTimeout(() => els.toast.classList.remove('show'), 3600);
  }

  async function api(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = null;
    try { data = await response.json(); } catch { /* ignore */ }
    if (!response.ok || !data?.ok) throw new Error(data?.error || `Ошибка сервера (${response.status})`);
    return data;
  }

  function setBanner(message) {
    if (!message) {
      els.errorBanner.hidden = true;
      els.errorBanner.textContent = '';
      return;
    }
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = message;
  }

  function updateModeLabel(mode) {
    const labels = { running: 'Работает', paused: 'Пауза', stopped: 'Остановлено' };
    const label = labels[mode] || 'Подключение…';
    els.modeLabel.textContent = label;
    els.statusMode.textContent = label;
    els.statusMode.dataset.mode = mode;
    els.modePill.dataset.mode = mode;
    document.body.dataset.mode = mode;
  }

  function updateToolbarState(data) {
    const disabled = state.modeBusy || !data?.ready;
    for (const button of [els.btnStop, els.btnStart, els.btnPause]) button.disabled = disabled;
    els.btnAdd.disabled = state.modeBusy || !data?.ready;
  }

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function createTorrentRow(torrent, data) {
    const status = statusInfo(torrent, data);
    const row = createElement('article', 'torrent');
    row.dataset.id = String(torrent.id);
    if (torrent.complete) row.classList.add('complete');
    if (Number(torrent.error) === 3) row.classList.add('has-error');
    row.tabIndex = 0;
    row.setAttribute('aria-label', `${torrent.name}. ${status.label}. ${formatPercent(torrent.percent)}`);

    const top = createElement('div', 'torrent-row');
    const title = createElement('div', 'torrent-title');
    title.appendChild(createElement('div', 'torrent-name', torrent.name));
    const meta = createElement('div', 'torrent-meta');
    meta.appendChild(createElement('span', '', formatBytes(torrent.size)));
    if (torrent.active) {
      const share = Math.round((torrent.share || 0) * 100);
      meta.appendChild(createElement('span', 'priority-badge', `приоритет ${torrent.priority} · ${share}%`));
    }
    if (!torrent.complete && Number(torrent.eta) >= 0) {
      meta.appendChild(createElement('span', '', `осталось ${formatEta(torrent.eta)}`));
    }
    if (torrent.complete) {
      meta.appendChild(createElement('span', '', `рейтинг ${formatRatio(torrent.ratio)}×`));
    }
    title.appendChild(meta);

    const side = createElement('div', 'torrent-side');
    side.appendChild(createElement('span', `torrent-status ${status.cls}`, status.label));
    const speeds = createElement('span', 'speed');
    if (Number(torrent.rateDown) > 0) speeds.appendChild(document.createTextNode(`↓ ${formatSpeed(torrent.rateDown)} `));
    if (Number(torrent.rateUp) > 0) speeds.appendChild(document.createTextNode(`↑ ${formatSpeed(torrent.rateUp)}`));
    if (!speeds.textContent) speeds.textContent = '—';
    side.appendChild(speeds);
    top.append(title, side);
    row.appendChild(top);

    const bottom = createElement('div', 'torrent-bottom');
    const progress = createElement('div', 'torrent-progress');
    const fill = createElement('div', 'torrent-progress-fill');
    fill.style.width = `${Math.max(0, Math.min(100, Number(torrent.percent) * 100))}%`;
    progress.appendChild(fill);
    bottom.append(progress, createElement('span', 'torrent-percent', formatPercent(torrent.percent)));
    row.appendChild(bottom);

    if (torrent.errorString) {
      row.appendChild(createElement('div', 'torrent-error', String(torrent.errorString)));
    }

    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openContextMenu(event.clientX, event.clientY, torrent);
    });
    row.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        const rect = row.getBoundingClientRect();
        openContextMenu(rect.right - 20, rect.top + 24, torrent);
      }
    });
    return row;
  }

  function renderDownloads(data) {
    els.loadingNote.hidden = Boolean(data.ready);
    els.torrentList.replaceChildren();
    if (!data.ready) {
      els.emptyState.hidden = true;
      return;
    }
    const visibleTorrents = data.torrents.filter((torrent) => !torrent.complete);
    const fragment = document.createDocumentFragment();
    for (const torrent of visibleTorrents) fragment.appendChild(createTorrentRow(torrent, data));
    els.torrentList.appendChild(fragment);
    els.emptyState.hidden = visibleTorrents.length > 0;
  }

  function fillSettings(data) {
    if (!data?.settings) return;
    els.settingsDownloadDir.value = data.settings.downloadDir;
    els.settingsCompletedDir.value = data.settings.completedDir;
    els.settingsAutoMove.checked = Boolean(data.settings.autoMove);
    els.settingsSequential.checked = Boolean(data.settings.sequential);
    state.settingsDirty = false;
  }

  function updateRules(data) {
    if (!data?.rules) return;
    els.ruleMax.textContent = String(data.rules.maxDownloads);
    els.ruleWeights.textContent = data.rules.weights.join(' / ');
    els.ruleUp.textContent = String(Math.round((data.rules.uploadLimitKbps * 8) / 1000));
  }

  function applyState(data) {
    state.data = data;
    state.online = true;
    updateModeLabel(data.mode);
    updateToolbarState(data);
    updateRules(data);
    els.totalDown.textContent = formatSpeed(data.totals?.downloadSpeed);
    els.totalUp.textContent = formatSpeed(data.totals?.uploadSpeed);
    els.activeCount.textContent = `скачивается ${data.totals?.activeDownloadCount ?? 0} из ${data.rules?.maxDownloads ?? 5}`;
    els.activeCount.title = 'Активные скачивания / максимум';
    els.statusDownload.textContent = formatSpeed(data.totals?.downloadSpeed);
    els.statusUpload.textContent = formatSpeed(data.totals?.uploadSpeed);
    els.statusActive.textContent = `${data.totals?.activeDownloadCount ?? 0} / ${data.rules?.maxDownloads ?? 5}`;
    setBanner(data.error ? String(data.error) : '');
    if (state.view === 'downloads') renderDownloads(data);
    if (state.view === 'settings' && !state.settingsDirty) fillSettings(data);
  }

  async function refreshOnce() {
    try {
      const response = await fetch('/api/state', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      applyState(data);
    } catch (error) {
      state.online = false;
      updateModeLabel('loading');
      els.modeLabel.textContent = 'Нет связи';
      els.statusMode.textContent = 'Нет связи';
      els.modePill.dataset.mode = 'loading';
      setBanner(`Нет связи с FDtorrent: ${error.message}`);
      updateToolbarState(state.data);
    }
  }

  async function poll() {
    await refreshOnce();
    window.setTimeout(poll, 1000);
  }

  function switchView(view, updateHash = true) {
    if (view !== 'downloads' && view !== 'settings') return;
    state.view = view;
    for (const item of els.navItems) {
      const active = item.dataset.view === view;
      item.classList.toggle('is-active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    for (const name of Object.keys(els.views)) els.views[name].hidden = name !== view;
    hideContextMenu();
    if (view === 'settings' && state.data?.ready) {
      fillSettings(state.data);
      els.settingsError.hidden = true;
      els.settingsSaved.hidden = true;
    }
    if (view === 'downloads' && state.data) renderDownloads(state.data);
    if (updateHash) {
      const hash = view === 'settings' ? '#settings' : '';
      if (window.location.hash !== hash) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
      }
    }
  }

  async function changeMode(nextMode) {
    if (state.modeBusy) return;
    state.modeBusy = true;
    updateToolbarState(state.data);
    try {
      await api('/api/mode', { mode: nextMode });
      await refreshOnce();
    } catch (error) {
      toast(error.message, true);
    } finally {
      state.modeBusy = false;
      updateToolbarState(state.data);
    }
  }

  function openAddDialog() {
    if (!els.addDialog.open) {
      els.addError.hidden = true;
      els.addError.textContent = '';
      els.magnetInput.value = '';
      els.torrentFile.value = '';
      els.filePickName.textContent = 'Файл не выбран';
      els.addDialog.showModal();
      window.setTimeout(() => els.magnetInput.focus(), 20);
    }
  }

  function closeAddDialog() {
    if (els.addDialog.open) els.addDialog.close();
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        resolve(result.includes(',') ? result.slice(result.indexOf(',') + 1) : result);
      };
      reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл'));
      reader.readAsDataURL(file);
    });
  }

  async function addPayload(payload) {
    const result = await api('/api/add', payload);
    return result;
  }

  async function addTorrentFiles(files) {
    const torrents = Array.from(files).filter((file) => file.name.toLowerCase().endsWith('.torrent') || file.type === 'application/x-bittorrent');
    if (torrents.length === 0) {
      throw new Error('Нужен .torrent-файл');
    }
    let added = 0;
    let duplicate = 0;
    for (const file of torrents) {
      try {
        const metainfo = await fileToBase64(file);
        const result = await addPayload({ metainfo });
        if (result.duplicate) duplicate += 1;
        else added += 1;
      } catch (error) {
        throw new Error(`${file.name}: ${error.message}`);
      }
    }
    return { added, duplicate, count: torrents.length };
  }

  async function addMagnet(magnet) {
    return addPayload({ magnet });
  }

  function showAddMessage(message) {
    els.addError.hidden = !message;
    els.addError.textContent = message || '';
  }

  async function submitAddForm(event) {
    event.preventDefault();
    const magnet = els.magnetInput.value.trim();
    const files = Array.from(els.torrentFile.files || []);
    if (!magnet && files.length === 0) {
      showAddMessage('Вставьте magnet-ссылку или выберите .torrent-файл.');
      return;
    }
    if (magnet && !magnet.toLowerCase().startsWith('magnet:')) {
      showAddMessage('Magnet-ссылка должна начинаться с magnet:?.');
      return;
    }
    els.addSubmit.disabled = true;
    els.addSubmit.textContent = 'Добавляю…';
    showAddMessage('');
    try {
      let added = 0;
      let duplicate = 0;
      if (magnet) {
        const result = await addMagnet(magnet);
        if (result.duplicate) duplicate += 1;
        else added += 1;
      }
      if (files.length > 0) {
        const result = await addTorrentFiles(files);
        added += result.added;
        duplicate += result.duplicate;
      }
      closeAddDialog();
      await refreshOnce();
      if (duplicate && !added) toast('Такой торрент уже есть в списке.', true);
      else if (duplicate) toast(`Добавлено: ${added}. Уже были: ${duplicate}.`);
      else toast(added === 1 ? 'Торрент добавлен.' : `Добавлено торрентов: ${added}.`);
    } catch (error) {
      showAddMessage(error.message);
    } finally {
      els.addSubmit.disabled = false;
      els.addSubmit.textContent = 'Добавить';
    }
  }

  function openContextMenu(clientX, clientY, torrent) {
    state.contextTarget = torrent;
    els.contextMenu.hidden = false;
    const width = els.contextMenu.offsetWidth || 190;
    const height = els.contextMenu.offsetHeight || 44;
    els.contextMenu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - width - 8))}px`;
    els.contextMenu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - height - 8))}px`;
  }

  function hideContextMenu() {
    els.contextMenu.hidden = true;
    state.contextTarget = null;
  }

  function openDeleteDialog(torrent) {
    state.deleteTarget = torrent;
    els.deleteName.textContent = torrent.name;
    els.deleteDialog.showModal();
  }

  async function deleteTorrent(deleteFiles) {
    const target = state.deleteTarget;
    if (!target) return;
    const buttons = [els.deleteTorrentOnly, els.deleteWithFiles];
    for (const button of buttons) button.disabled = true;
    try {
      await api('/api/delete', { id: target.id, deleteFiles });
      els.deleteDialog.close();
      state.deleteTarget = null;
      await refreshOnce();
      toast(deleteFiles ? 'Торрент и данные удалены.' : 'Торрент удалён, данные оставлены.');
    } catch (error) {
      toast(error.message, true);
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }

  function readDroppedMagnet(dataTransfer) {
    for (const type of ['text/uri-list', 'text/plain']) {
      let value = '';
      try { value = dataTransfer.getData(type) || ''; } catch { /* ignore */ }
      const match = value.split(/\r?\n/).find((line) => line.trim().toLowerCase().startsWith('magnet:'));
      if (match) return match.trim();
    }
    return '';
  }

  async function handleDrop(event) {
    const files = Array.from(event.dataTransfer?.files || []);
    const magnet = readDroppedMagnet(event.dataTransfer);
    if (files.length === 0 && !magnet) {
      toast('Перетащите .torrent-файл или magnet-ссылку.', true);
      return;
    }
    try {
      let added = 0;
      let duplicate = 0;
      if (magnet) {
        const result = await addMagnet(magnet);
        if (result.duplicate) duplicate += 1;
        else added += 1;
      }
      if (files.length > 0) {
        const result = await addTorrentFiles(files);
        added += result.added;
        duplicate += result.duplicate;
      }
      await refreshOnce();
      if (duplicate && !added) toast('Такой торрент уже есть в списке.', true);
      else if (duplicate) toast(`Добавлено: ${added}. Уже были: ${duplicate}.`);
      else toast(added === 1 ? 'Торрент добавлен.' : `Добавлено торрентов: ${added}.`);
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    els.settingsError.hidden = true;
    els.settingsSaved.hidden = true;
    els.settingsSave.disabled = true;
    try {
      const result = await api('/api/settings', {
        downloadDir: els.settingsDownloadDir.value.trim(),
        completedDir: els.settingsCompletedDir.value.trim(),
        autoMove: els.settingsAutoMove.checked,
        sequential: els.settingsSequential.checked,
      });
      if (result.settings) {
        state.data = { ...(state.data || {}), settings: result.settings };
        fillSettings(state.data);
      }
      els.settingsSaved.hidden = false;
      window.setTimeout(() => { els.settingsSaved.hidden = true; }, 2500);
      await refreshOnce();
    } catch (error) {
      state.settingsDirty = true;
      els.settingsError.hidden = false;
      els.settingsError.textContent = error.message;
    } finally {
      els.settingsSave.disabled = false;
    }
  }

  function bindEvents() {
    for (const item of els.navItems) {
      item.addEventListener('click', () => switchView(item.dataset.view));
    }

    els.btnStop.addEventListener('click', () => changeMode('stopped'));
    els.btnStart.addEventListener('click', () => changeMode('running'));
    els.btnPause.addEventListener('click', () => changeMode('paused'));
    els.btnAdd.addEventListener('click', openAddDialog);
    els.addForm.addEventListener('submit', submitAddForm);
    els.addCancel.addEventListener('click', closeAddDialog);
    els.addCancelX.addEventListener('click', closeAddDialog);
    els.addDialog.addEventListener('click', (event) => {
      if (event.target === els.addDialog) closeAddDialog();
    });
    els.torrentFile.addEventListener('change', () => {
      const names = Array.from(els.torrentFile.files || []).map((file) => file.name);
      els.filePickName.textContent = names.length ? names.join(', ') : 'Файл не выбран';
    });
    els.magnetInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        els.addForm.requestSubmit();
      }
    });

    els.settingsForm.addEventListener('input', () => {
      state.settingsDirty = true;
      els.settingsSaved.hidden = true;
      els.settingsError.hidden = true;
    });
    els.settingsForm.addEventListener('submit', saveSettings);

    els.contextDelete.addEventListener('click', () => {
      const target = state.contextTarget;
      hideContextMenu();
      if (target) openDeleteDialog(target);
    });
    els.contextVerify.addEventListener('click', async () => {
      const target = state.contextTarget;
      hideContextMenu();
      if (!target) return;
      try {
        await api('/api/verify', { id: target.id });
        await refreshOnce();
        toast('Проверка файлов по хешам запущена.');
      } catch (error) {
        toast(error.message, true);
      }
    });
    document.addEventListener('click', (event) => {
      if (!els.contextMenu.hidden && !els.contextMenu.contains(event.target)) hideContextMenu();
    });
    window.addEventListener('blur', hideContextMenu);
    window.addEventListener('resize', hideContextMenu);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') hideContextMenu();
    });

    els.deleteCancelX.addEventListener('click', () => els.deleteDialog.close());
    els.deleteTorrentOnly.addEventListener('click', () => deleteTorrent(false));
    els.deleteWithFiles.addEventListener('click', () => deleteTorrent(true));
    els.deleteDialog.addEventListener('close', () => { state.deleteTarget = null; });

    function hasDraggableData(event) {
      const types = Array.from(event.dataTransfer?.types || []);
      return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/plain');
    }
    document.addEventListener('dragenter', (event) => {
      if (!hasDraggableData(event)) return;
      event.preventDefault();
      state.dragDepth += 1;
      els.dropOverlay.hidden = false;
    });
    document.addEventListener('dragover', (event) => {
      if (!hasDraggableData(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('dragleave', () => {
      state.dragDepth = Math.max(0, state.dragDepth - 1);
      if (state.dragDepth === 0) els.dropOverlay.hidden = true;
    });
    document.addEventListener('drop', (event) => {
      if (!hasDraggableData(event)) return;
      event.preventDefault();
      state.dragDepth = 0;
      els.dropOverlay.hidden = true;
      void handleDrop(event);
    });

    document.addEventListener('paste', (event) => {
      const target = event.target;
      if (target && (target.closest?.('input, textarea, [contenteditable="true"]') || target.isContentEditable)) return;
      const text = (event.clipboardData?.getData('text/plain') || '').trim();
      if (!text.toLowerCase().startsWith('magnet:')) return;
      event.preventDefault();
      addMagnet(text).then(async (result) => {
        await refreshOnce();
        if (result.duplicate) toast('Такой торрент уже есть в списке.', true);
        else toast('Торрент добавлен.');
      }).catch((error) => toast(error.message, true));
    });
    window.addEventListener('hashchange', () => {
      switchView(window.location.hash === '#settings' ? 'settings' : 'downloads', false);
    });
  }

  bindEvents();
  switchView(window.location.hash === '#settings' ? 'settings' : 'downloads', false);
  void poll();
})();
