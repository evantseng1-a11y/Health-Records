(() => {
  'use strict';

  const STORAGE_KEYS = {
    BP: 'health_records_bp_v1',
    GLUCOSE: 'health_records_glucose_v1',
    DELETES: 'health_records_deletes_v1',
    CONFIG: 'health_records_sync_config_v1',
  };

  const state = {
    mode: 'bp', // 'bp' | 'glucose' | 'both'
    glucoseUnit: 'mgdl', // 'mgdl' | 'mmol'
    chartType: 'bp', // 'bp' | 'glucose'
    chartRange: '7', // '7' | '14' | '30' | 'all'
    timelineFilter: 'all', // 'all' | 'bp' | 'glucose'
    filterDate: '',
    editing: null, // { type: 'bp' | 'glucose', id: string } | null
    bpRecords: [],
    glucoseRecords: [],
    deletedQueue: [], // [{ recordType, id }]
    config: {
      appsScriptUrl: '',
      sheetUrl: '',
      apiToken: '',
      lastSyncAt: '',
      sheetName: '',
    },
    isSyncing: false,
    gasCodeText: '',
  };

  const $ = (id) => document.getElementById(id);

  // ===== Date & Time Helpers (Local Timezone) =====
  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function getLocalDateStr(d = new Date()) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function getLocalTimeStr(d = new Date()) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDisplayDate(dateStr) {
    if (!dateStr) return '未知日期';
    const today = getLocalDateStr();
    const yesterdayDate = new Date();
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = getLocalDateStr(yesterdayDate);

    const [y, m, day] = dateStr.split('-').map(Number);
    const dObj = new Date(y, (m || 1) - 1, day || 1);
    const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    const weekday = weekdays[dObj.getDay()] || '';
    const formatted = `${y}/${pad2(m)}/${pad2(day)} (週${weekday})`;

    if (dateStr === today) return `今天 · ${formatted}`;
    if (dateStr === yesterday) return `昨天 · ${formatted}`;
    return formatted;
  }

  function formatShortDate(dateStr) {
    if (!dateStr) return '';
    const parts = dateStr.split('-');
    if (parts.length !== 3) return dateStr;
    return `${Number(parts[1])}/${Number(parts[2])}`;
  }

  function generateId(prefix) {
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}_${Date.now()}_${rand}`;
  }

  function guessDefaultPeriod(hour) {
    if (hour < 7) return '起床';
    if (hour < 9) return '早餐前';
    if (hour < 12) return '上午';
    if (hour < 14) return '中午';
    if (hour < 18) return '下午';
    if (hour < 22) return '晚上';
    return '睡前';
  }

  function guessDefaultTiming(hour) {
    if (hour < 9) return '空腹';
    if (hour < 11) return '餐後2小時';
    if (hour < 13) return '餐前';
    if (hour < 16) return '餐後2小時';
    if (hour < 19) return '餐前';
    if (hour < 22) return '餐後2小時';
    return '睡前';
  }

  // ===== Clinical Reference Classification =====
  function classifyBp(sys, dia) {
    if (!Number.isFinite(sys) || !Number.isFinite(dia)) {
      return { label: '待輸入', level: 'normal', hint: '' };
    }
    if (sys < 90 || dia < 60) {
      return { label: '血壓偏低', level: 'low', hint: '數值低於 90/60 mmHg，請留意是否頭暈不適' };
    }
    if (sys >= 140 || dia >= 90) {
      return { label: '第二期高血壓', level: 'alert', hint: '≥ 140/90 mmHg，建議持續追蹤並諮詢醫師' };
    }
    if ((sys >= 130 && sys < 140) || (dia >= 80 && dia < 90)) {
      return { label: '第一期高血壓', level: 'high', hint: '130–139 / 80–89 mmHg，留意飲食少鹽與規律量測' };
    }
    if (sys >= 120 && sys < 130 && dia < 80) {
      return { label: '血壓偏高', level: 'elevated', hint: '120–129 / <80 mmHg，保持規律作息與運動' };
    }
    return { label: '正常範圍', level: 'normal', hint: '理想居家血壓（< 120/80 mmHg）' };
  }

  function classifyGlucose(mgDl, timing) {
    if (!Number.isFinite(mgDl)) {
      return { label: '待輸入', level: 'normal', hint: '' };
    }
    if (mgDl < 70) {
      return { label: '血糖偏低', level: 'alert', hint: '低於 70 mg/dL，請留意低血糖症狀並適當補充糖分' };
    }
    const isFasting = timing === '空腹' || timing === '餐前';
    if (isFasting) {
      if (mgDl <= 99) {
        return { label: '正常範圍', level: 'normal', hint: '空腹/餐前理想值（70–99 mg/dL）' };
      }
      if (mgDl <= 125) {
        return { label: '偏高', level: 'elevated', hint: '空腹/餐前偏高（100–125 mg/dL）' };
      }
      return { label: '過高', level: 'alert', hint: '空腹/餐前 ≥ 126 mg/dL，建議留意飲食並諮詢醫師' };
    } else {
      if (mgDl < 140) {
        return { label: '正常範圍', level: 'normal', hint: '餐後/隨機理想值（< 140 mg/dL）' };
      }
      if (mgDl < 200) {
        return { label: '偏高', level: 'high', hint: '餐後/隨機偏高（140–199 mg/dL）' };
      }
      return { label: '過高', level: 'alert', hint: '≥ 200 mg/dL，建議記錄飲食內容並與醫師討論' };
    }
  }

  function mgToMmol(mg) {
    return Math.round((mg / 18.0182) * 10) / 10;
  }

  function mmolToMg(mmol) {
    return Math.round(mmol * 18.0182);
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ===== Storage Persistence =====
  function loadState() {
    try {
      const bp = JSON.parse(localStorage.getItem(STORAGE_KEYS.BP) || '[]');
      const gl = JSON.parse(localStorage.getItem(STORAGE_KEYS.GLUCOSE) || '[]');
      const del = JSON.parse(localStorage.getItem(STORAGE_KEYS.DELETES) || '[]');
      const cfg = JSON.parse(localStorage.getItem(STORAGE_KEYS.CONFIG) || '{}');
      state.bpRecords = Array.isArray(bp) ? bp : [];
      state.glucoseRecords = Array.isArray(gl) ? gl : [];
      state.deletedQueue = Array.isArray(del) ? del : [];
      state.config = { ...state.config, ...cfg };
    } catch (e) {
      console.warn('無法載入本機資料:', e);
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEYS.BP, JSON.stringify(state.bpRecords));
    localStorage.setItem(STORAGE_KEYS.GLUCOSE, JSON.stringify(state.glucoseRecords));
    localStorage.setItem(STORAGE_KEYS.DELETES, JSON.stringify(state.deletedQueue));
    localStorage.setItem(STORAGE_KEYS.CONFIG, JSON.stringify(state.config));
  }

  function importConfigFromUrlHash() {
    const hash = window.location.hash || '';
    if (!hash.startsWith('#cfg=')) return false;
    try {
      const encoded = decodeURIComponent(hash.slice(5));
      const jsonStr = decodeURIComponent(escape(atob(encoded)));
      const parsed = JSON.parse(jsonStr);
      let updated = false;
      if (parsed.api && typeof parsed.api === 'string') {
        state.config.appsScriptUrl = parsed.api.trim();
        updated = true;
      }
      if (parsed.sheet && typeof parsed.sheet === 'string') {
        state.config.sheetUrl = parsed.sheet.trim();
        updated = true;
      }
      if (typeof parsed.token === 'string') {
        state.config.apiToken = parsed.token.trim();
        updated = true;
      }
      if (updated) {
        saveState();
        // 清除網址列中的敏感設定參數
        history.replaceState(null, '', window.location.pathname + window.location.search);
        return true;
      }
    } catch (e) {
      console.warn('解析快速匯入設定失敗:', e);
    }
    return false;
  }

  // ===== Toast Notifications =====
  let toastTimer = null;
  function showToast(message, type = 'info') {
    const region = $('toastRegion');
    if (toastTimer) clearTimeout(toastTimer);
    region.innerHTML = '';
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    region.appendChild(el);
    toastTimer = setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      el.style.transition = 'opacity 180ms ease, transform 180ms ease';
      setTimeout(() => el.remove(), 200);
    }, 3000);
  }

  // ===== Form Logic =====
  function setFormToNow() {
    const now = new Date();
    $('recordDate').value = getLocalDateStr(now);
    $('recordTime').value = getLocalTimeStr(now);
    const hour = now.getHours();
    $('bpPeriodSelect').value = guessDefaultPeriod(hour);
    $('glucoseTimingSelect').value = guessDefaultTiming(hour);
    clearActiveChips();
  }

  function clearActiveChips() {
    document.querySelectorAll('#momentChips .chip').forEach((c) => c.classList.remove('active'));
  }

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll('.segmented-btn').forEach((btn) => {
      const active = btn.dataset.mode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const bpSec = $('bpSection');
    const glSec = $('glucoseSection');

    if (mode === 'bp') {
      bpSec.classList.remove('hidden');
      bpSec.classList.add('form-section-first');
      glSec.classList.add('hidden');
    } else if (mode === 'glucose') {
      bpSec.classList.add('hidden');
      glSec.classList.remove('hidden');
      glSec.classList.add('form-section-first');
    } else {
      bpSec.classList.remove('hidden');
      bpSec.classList.add('form-section-first');
      glSec.classList.remove('hidden');
      glSec.classList.remove('form-section-first');
    }

    updateLiveFeedback();
  }

  function updateLiveFeedback() {
    // BP live feedback
    const sys = parseFloat($('systolicInput').value);
    const dia = parseFloat($('diastolicInput').value);
    const hr = parseFloat($('heartRateInput').value);
    const bpBox = $('bpLiveFeedback');

    if (Number.isFinite(sys) && Number.isFinite(dia) && sys > 0 && dia > 0) {
      const cls = classifyBp(sys, dia);
      let hrHint = '';
      if (Number.isFinite(hr) && hr > 0) {
        if (hr < 60) hrHint = ' · 心跳偏慢';
        else if (hr > 100) hrHint = ' · 心跳偏快';
        else hrHint = ' · 心跳正常';
      }
      bpBox.className = `live-feedback status-${cls.level}`;
      bpBox.innerHTML = `<span>${escapeHtml(cls.label)}${escapeHtml(hrHint)}</span><span style="font-weight:500;opacity:.9;">${escapeHtml(cls.hint)}</span>`;
      bpBox.classList.remove('hidden');
    } else {
      bpBox.classList.add('hidden');
    }

    // Glucose live feedback
    const rawGl = parseFloat($('glucoseInput').value);
    const timing = $('glucoseTimingSelect').value;
    const glBox = $('glucoseLiveFeedback');
    const convHint = $('glucoseConvertedHint');

    if (Number.isFinite(rawGl) && rawGl > 0) {
      const mg = state.glucoseUnit === 'mgdl' ? Math.round(rawGl) : mmolToMg(rawGl);
      const mmol = state.glucoseUnit === 'mgdl' ? mgToMmol(rawGl) : Math.round(rawGl * 10) / 10;
      convHint.textContent = state.glucoseUnit === 'mgdl' ? `≈ ${mmol} mmol/L` : `≈ ${mg} mg/dL`;
      const cls = classifyGlucose(mg, timing);
      glBox.className = `live-feedback status-${cls.level}`;
      glBox.innerHTML = `<span>${escapeHtml(timing)}・${escapeHtml(cls.label)}</span><span style="font-weight:500;opacity:.9;">${escapeHtml(cls.hint)}</span>`;
      glBox.classList.remove('hidden');
    } else {
      convHint.textContent = '';
      glBox.classList.add('hidden');
    }
  }

  function resetFormInputs() {
    $('systolicInput').value = '';
    $('diastolicInput').value = '';
    $('heartRateInput').value = '';
    $('glucoseInput').value = '';
    $('noteInput').value = '';
    cancelEditing(false);
    setFormToNow();
    updateLiveFeedback();
  }

  function startEditing(type, id) {
    const list = type === 'bp' ? state.bpRecords : state.glucoseRecords;
    const rec = list.find((r) => r.id === id);
    if (!rec) return;

    state.editing = { type, id };
    setMode(type);
    $('recordDate').value = rec.date || getLocalDateStr();
    $('recordTime').value = rec.time || getLocalTimeStr();
    $('noteInput').value = rec.note || '';

    if (type === 'bp') {
      $('systolicInput').value = rec.systolic ?? '';
      $('diastolicInput').value = rec.diastolic ?? '';
      $('heartRateInput').value = rec.heartRate ?? '';
      $('bpPeriodSelect').value = rec.period || '起床';
      $('bpArmSelect').value = rec.arm || '左手';
    } else {
      if (state.glucoseUnit === 'mmol') {
        $('glucoseInput').value = rec.glucoseMmol ?? mgToMmol(rec.glucoseMgDl);
      } else {
        $('glucoseInput').value = rec.glucoseMgDl ?? '';
      }
      $('glucoseTimingSelect').value = rec.timing || '空腹';
    }

    $('formTitle').textContent = '編輯既有紀錄';
    $('editBannerText').textContent = `正在編輯 ${rec.date} ${rec.time} 的${type === 'bp' ? '血壓心跳' : '血糖'}紀錄`;
    $('editBanner').classList.remove('hidden');
    $('submitRecordBtn').textContent = '儲存修改並更新至 Google Sheet';
    updateLiveFeedback();

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function cancelEditing(resetNow = true) {
    state.editing = null;
    $('formTitle').textContent = '新增今日紀錄';
    $('editBanner').classList.add('hidden');
    updateSubmitButtonLabel();
    if (resetNow) {
      $('systolicInput').value = '';
      $('diastolicInput').value = '';
      $('heartRateInput').value = '';
      $('glucoseInput').value = '';
      $('noteInput').value = '';
      setFormToNow();
      updateLiveFeedback();
    }
  }

  function updateSubmitButtonLabel() {
    if (state.editing) {
      $('submitRecordBtn').textContent = '儲存修改並更新至 Google Sheet';
      return;
    }
    if (state.config.appsScriptUrl) {
      $('submitRecordBtn').textContent = '儲存並更新至 Google Sheet';
      $('submitHelperText').textContent = '儲存後將自動同步寫入您的 Google Sheet';
    } else {
      $('submitRecordBtn').textContent = '儲存紀錄（本機）';
      $('submitHelperText').textContent = '目前尚未連線 Google Sheet，紀錄會先安全保存於本機並可隨時一鍵同步';
    }
  }

  async function handleFormSubmit(e) {
    e.preventDefault();
    const date = $('recordDate').value;
    const time = $('recordTime').value;
    const note = $('noteInput').value.trim();

    if (!date || !time) {
      showToast('請填寫測量日期與時間', 'warning');
      return;
    }

    const nowIso = new Date().toISOString();
    const toSync = [];

    const wantBp = state.mode === 'bp' || state.mode === 'both';
    const wantGlucose = state.mode === 'glucose' || state.mode === 'both';

    if (wantBp) {
      const sys = parseInt($('systolicInput').value, 10);
      const dia = parseInt($('diastolicInput').value, 10);
      const hrVal = $('heartRateInput').value.trim();
      const hr = hrVal === '' ? null : parseInt(hrVal, 10);

      if (!Number.isFinite(sys) || !Number.isFinite(dia) || sys < 50 || sys > 280 || dia < 30 || dia > 180) {
        showToast('請輸入有效的收縮壓 (50–280) 與舒張壓 (30–180)', 'warning');
        $('systolicInput').focus();
        return;
      }
      if (hr !== null && (!Number.isFinite(hr) || hr < 30 || hr > 220)) {
        showToast('請輸入有效的心跳數值 (30–220 bpm)', 'warning');
        $('heartRateInput').focus();
        return;
      }

      const cls = classifyBp(sys, dia);
      const isEditBp = state.editing && state.editing.type === 'bp';
      const bpRec = {
        id: isEditBp ? state.editing.id : generateId('bp'),
        date,
        time,
        period: $('bpPeriodSelect').value,
        systolic: sys,
        diastolic: dia,
        heartRate: hr,
        arm: $('bpArmSelect').value,
        category: cls.label,
        note,
        updatedAt: nowIso,
        synced: false,
      };
      toSync.push({ recordType: 'bp', record: bpRec });
    }

    if (wantGlucose) {
      const rawGl = parseFloat($('glucoseInput').value);
      if (!Number.isFinite(rawGl) || rawGl <= 0) {
        showToast('請輸入有效的血糖數值', 'warning');
        $('glucoseInput').focus();
        return;
      }
      const mgDl = state.glucoseUnit === 'mgdl' ? Math.round(rawGl) : mmolToMg(rawGl);
      const mmol = state.glucoseUnit === 'mgdl' ? mgToMmol(mgDl) : Math.round(rawGl * 10) / 10;

      if (mgDl < 20 || mgDl > 650) {
        showToast('請確認血糖數值是否在合理範圍內 (20–650 mg/dL)', 'warning');
        $('glucoseInput').focus();
        return;
      }

      const timing = $('glucoseTimingSelect').value;
      const cls = classifyGlucose(mgDl, timing);
      const isEditGl = state.editing && state.editing.type === 'glucose';
      const glRec = {
        id: isEditGl ? state.editing.id : generateId('gl'),
        date,
        time,
        timing,
        glucoseMgDl: mgDl,
        glucoseMmol: mmol,
        status: cls.label,
        note,
        updatedAt: nowIso,
        synced: false,
      };
      toSync.push({ recordType: 'glucose', record: glRec });
    }

    // Save locally immediately
    toSync.forEach(({ recordType, record }) => {
      const arr = recordType === 'bp' ? state.bpRecords : state.glucoseRecords;
      const idx = arr.findIndex((r) => r.id === record.id);
      if (idx >= 0) {
        arr[idx] = record;
      } else {
        arr.unshift(record);
      }
    });

    const wasEditing = Boolean(state.editing);
    saveState();
    resetFormInputs();
    renderAll();

    // Sync to Google Sheet if configured
    if (state.config.appsScriptUrl) {
      let allOk = true;
      for (const item of toSync) {
        const ok = await pushSingleUpsert(item.recordType, item.record);
        if (!ok) allOk = false;
      }
      if (allOk) {
        showToast(wasEditing ? '已修改並同步更新至 Google Sheet' : '已儲存並同步更新至 Google Sheet', 'success');
      } else {
        showToast('已保存於本機，但 Google Sheet 同步失敗（可稍後點擊「立即同步」重試）', 'warning');
      }
      renderAll();
    } else {
      showToast(wasEditing ? '已修改紀錄（本機保存）' : '已新增紀錄（本機保存，設定 Google Sheet 後即可同步）', 'success');
    }
  }

  async function deleteRecord(type, id) {
    const label = type === 'bp' ? '血壓心跳' : '血糖';
    if (!window.confirm(`確定要刪除這筆${label}紀錄嗎？若已連線 Google Sheet，試算表內對應列也會一併移除。`)) {
      return;
    }

    if (type === 'bp') {
      state.bpRecords = state.bpRecords.filter((r) => r.id !== id);
    } else {
      state.glucoseRecords = state.glucoseRecords.filter((r) => r.id !== id);
    }

    if (state.editing && state.editing.id === id) {
      cancelEditing(true);
    }

    state.deletedQueue.push({ recordType: type, id });
    saveState();
    renderAll();

    if (state.config.appsScriptUrl) {
      const ok = await pushSingleDelete(type, id);
      if (ok) {
        state.deletedQueue = state.deletedQueue.filter((d) => !(d.recordType === type && d.id === id));
        saveState();
        showToast('已刪除並同步自 Google Sheet 移除', 'success');
      } else {
        showToast('已從本機刪除，下次同步時將一併從 Google Sheet 移除', 'warning');
      }
      renderHeaderSyncStatus();
    } else {
      showToast('已刪除紀錄', 'info');
    }
  }

  // ===== Google Apps Script Sync Engine =====
  async function callAppsScriptGet(action) {
    const baseUrl = state.config.appsScriptUrl.trim();
    if (!baseUrl) throw new Error('尚未設定 Apps Script 網址');
    const url = new URL(baseUrl);
    url.searchParams.set('action', action);
    if (state.config.apiToken) {
      url.searchParams.set('token', state.config.apiToken);
    }
    const resp = await fetch(url.toString(), { method: 'GET', redirect: 'follow' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data || !data.ok) throw new Error((data && data.error) || '伺服器回應異常');
    return data;
  }

  async function callAppsScriptPost(payload) {
    const baseUrl = state.config.appsScriptUrl.trim();
    if (!baseUrl) throw new Error('尚未設定 Apps Script 網址');
    const body = { ...payload };
    if (state.config.apiToken) {
      body.token = state.config.apiToken;
    }
    // 使用 text/plain 避免觸發瀏覽器 CORS preflight (OPTIONS)
    const resp = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data || !data.ok) throw new Error((data && data.error) || '同步失敗');
    return data;
  }

  async function pushSingleUpsert(recordType, record) {
    state.isSyncing = true;
    renderHeaderSyncStatus();
    try {
      await callAppsScriptPost({ action: 'upsert', recordType, record });
      const arr = recordType === 'bp' ? state.bpRecords : state.glucoseRecords;
      const target = arr.find((r) => r.id === record.id);
      if (target) target.synced = true;
      state.config.lastSyncAt = new Date().toISOString();
      saveState();
      return true;
    } catch (err) {
      console.error('單筆同步失敗:', err);
      return false;
    } finally {
      state.isSyncing = false;
      renderHeaderSyncStatus();
    }
  }

  async function pushSingleDelete(recordType, id) {
    state.isSyncing = true;
    renderHeaderSyncStatus();
    try {
      await callAppsScriptPost({ action: 'delete', recordType, id });
      state.config.lastSyncAt = new Date().toISOString();
      saveState();
      return true;
    } catch (err) {
      console.error('刪除同步失敗:', err);
      return false;
    } finally {
      state.isSyncing = false;
      renderHeaderSyncStatus();
    }
  }

  function mergeRemoteRecords(localList, remoteList, deletedIdsSet) {
    const map = new Map();
    remoteList.forEach((rec) => {
      if (rec && rec.id && !deletedIdsSet.has(rec.id)) {
        map.set(rec.id, { ...rec, synced: true });
      }
    });
    localList.forEach((rec) => {
      if (!rec || !rec.id || deletedIdsSet.has(rec.id)) return;
      const existing = map.get(rec.id);
      if (!existing) {
        map.set(rec.id, rec);
      } else {
        const localTs = Date.parse(rec.updatedAt || '') || 0;
        const remoteTs = Date.parse(existing.updatedAt || '') || 0;
        if (localTs > remoteTs) {
          map.set(rec.id, rec);
        }
      }
    });
    return Array.from(map.values());
  }

  async function runFullBidirectionalSync(silent = false) {
    if (!state.config.appsScriptUrl) {
      if (!silent) showToast('請先填入 Google Apps Script 網址', 'warning');
      return false;
    }
    if (state.isSyncing) return false;

    state.isSyncing = true;
    renderHeaderSyncStatus();

    try {
      const pendingBp = state.bpRecords.filter((r) => !r.synced);
      const pendingGlucose = state.glucoseRecords.filter((r) => !r.synced);
      const pendingDeletes = [...state.deletedQueue];

      let data;
      if (pendingBp.length > 0 || pendingGlucose.length > 0 || pendingDeletes.length > 0) {
        data = await callAppsScriptPost({
          action: 'batchUpsert',
          bp: pendingBp,
          glucose: pendingGlucose,
          deletes: pendingDeletes,
        });
        state.deletedQueue = [];
      } else {
        data = await callAppsScriptGet('list');
      }

      const deletedBpIds = new Set(pendingDeletes.filter((d) => d.recordType === 'bp').map((d) => d.id));
      const deletedGlIds = new Set(pendingDeletes.filter((d) => d.recordType === 'glucose').map((d) => d.id));

      // 將已上傳的項目改為已同步
      pendingBp.forEach((r) => { r.synced = true; });
      pendingGlucose.forEach((r) => { r.synced = true; });

      state.bpRecords = mergeRemoteRecords(state.bpRecords, data.bp || [], deletedBpIds);
      state.glucoseRecords = mergeRemoteRecords(state.glucoseRecords, data.glucose || [], deletedGlIds);

      if (data.sheetName) state.config.sheetName = data.sheetName;
      if (data.sheetUrl && !state.config.sheetUrl) state.config.sheetUrl = data.sheetUrl;
      state.config.lastSyncAt = new Date().toISOString();
      saveState();

      if (!silent) {
        showToast(
          `同步完成！共 ${state.bpRecords.length} 筆血壓心跳、${state.glucoseRecords.length} 筆血糖紀錄`,
          'success'
        );
      }
      renderAll();
      return true;
    } catch (err) {
      console.error('雙向同步失敗:', err);
      if (!silent) {
        showToast(`同步失敗：${err.message}`, 'error');
      }
      return false;
    } finally {
      state.isSyncing = false;
      renderHeaderSyncStatus();
    }
  }

  // ===== Rendering: Header Sync Pill =====
  function getPendingCount() {
    return (
      state.bpRecords.filter((r) => !r.synced).length +
      state.glucoseRecords.filter((r) => !r.synced).length +
      state.deletedQueue.length
    );
  }

  function renderHeaderSyncStatus() {
    const pill = $('openSyncModalBtn');
    const text = $('headerSyncText');
    const quickBtn = $('quickSyncBtn');
    const sheetLink = $('openSheetLink');
    const pending = getPendingCount();

    pill.classList.remove('connected', 'pending', 'syncing');

    if (state.isSyncing) {
      pill.classList.add('syncing');
      text.textContent = 'Google Sheet 同步中…';
    } else if (!state.config.appsScriptUrl) {
      text.textContent = pending > 0 ? `Google Sheet：未連線 (${pending} 筆待同步)` : 'Google Sheet：尚未連線';
    } else if (pending > 0) {
      pill.classList.add('pending');
      text.textContent = `待同步 ${pending} 筆`;
    } else {
      pill.classList.add('connected');
      const timeLabel = state.config.lastSyncAt
        ? ` · ${getLocalTimeStr(new Date(state.config.lastSyncAt))}`
        : '';
      text.textContent = `已連線 Google Sheet${timeLabel}`;
    }

    quickBtn.classList.toggle('hidden', !state.config.appsScriptUrl);
    if (state.config.sheetUrl) {
      sheetLink.href = state.config.sheetUrl;
      sheetLink.classList.remove('hidden');
    } else {
      sheetLink.classList.add('hidden');
    }

    updateSubmitButtonLabel();
  }

  // ===== Rendering: Today's Summary =====
  function renderTodaySummary() {
    const today = getLocalDateStr();
    const todayBp = state.bpRecords.filter((r) => r.date === today);
    const todayGl = state.glucoseRecords.filter((r) => r.date === today);
    const total = todayBp.length + todayGl.length;

    $('todayCountValue').innerHTML = `${total}<span class="summary-unit">筆</span>`;
    $('todayCountMeta').textContent = `血壓 ${todayBp.length} 筆 · 血糖 ${todayGl.length} 筆`;

    if (todayBp.length > 0) {
      const avgSys = Math.round(todayBp.reduce((s, r) => s + Number(r.systolic || 0), 0) / todayBp.length);
      const avgDia = Math.round(todayBp.reduce((s, r) => s + Number(r.diastolic || 0), 0) / todayBp.length);
      const hrList = todayBp.filter((r) => Number.isFinite(Number(r.heartRate)) && r.heartRate !== null);
      const avgHr = hrList.length
        ? Math.round(hrList.reduce((s, r) => s + Number(r.heartRate), 0) / hrList.length)
        : null;
      const cls = classifyBp(avgSys, avgDia);

      $('todayBpValue').innerHTML = `${avgSys}/${avgDia}<span class="summary-unit">mmHg</span>`;
      $('todayBpMeta').textContent = avgHr
        ? `平均心跳 ${avgHr} bpm · ${cls.label}`
        : `${cls.label}（共 ${todayBp.length} 筆）`;
    } else {
      $('todayBpValue').textContent = '—';
      $('todayBpMeta').textContent = '尚無今日血壓紀錄';
    }

    if (todayGl.length > 0) {
      const avgMg = Math.round(todayGl.reduce((s, r) => s + Number(r.glucoseMgDl || 0), 0) / todayGl.length);
      const minMg = Math.min(...todayGl.map((r) => Number(r.glucoseMgDl || 0)));
      const maxMg = Math.max(...todayGl.map((r) => Number(r.glucoseMgDl || 0)));
      $('todayGlucoseValue').innerHTML = `${avgMg}<span class="summary-unit">mg/dL</span>`;
      $('todayGlucoseMeta').textContent =
        todayGl.length > 1
          ? `範圍 ${minMg}–${maxMg} mg/dL（${mgToMmol(avgMg)} mmol/L）`
          : `${todayGl[0].timing || '血糖'} · ${mgToMmol(avgMg)} mmol/L`;
    } else {
      $('todayGlucoseValue').textContent = '—';
      $('todayGlucoseMeta').textContent = '尚無今日血糖紀錄';
    }
  }

  // ===== Rendering: Interactive SVG Trend Chart =====
  function filterByRange(records, range) {
    const sorted = [...records].sort((a, b) =>
      `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)
    );
    if (range === 'all') return sorted;
    const days = parseInt(range, 10);
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - (days - 1));
    const cutoffStr = getLocalDateStr(cutoff);
    return sorted.filter((r) => r.date >= cutoffStr);
  }

  function renderChart() {
    const area = $('chartRenderArea');
    const legend = $('chartLegend');
    const tooltip = $('chartTooltip');
    tooltip.classList.remove('visible');

    const isBp = state.chartType === 'bp';
    const data = filterByRange(isBp ? state.bpRecords : state.glucoseRecords, state.chartRange);

    if (isBp) {
      legend.innerHTML = `
        <span class="legend-item"><span class="legend-line" style="background:var(--bp-sys);"></span>收縮壓 (mmHg)</span>
        <span class="legend-item"><span class="legend-line" style="background:var(--bp-dia);"></span>舒張壓 (mmHg)</span>
        <span class="legend-item"><span class="legend-line" style="background:var(--bp-hr);opacity:.85;"></span>心跳 (bpm)</span>
        <span class="legend-item"><span class="legend-swatch" style="background:rgba(15,118,110,0.12);border:1px solid rgba(15,118,110,0.28);"></span>參考區間 (80–120)</span>
      `;
    } else {
      legend.innerHTML = `
        <span class="legend-item"><span class="legend-swatch" style="background:var(--glucose-fasting);border-radius:50%;"></span>空腹 / 餐前</span>
        <span class="legend-item"><span class="legend-swatch" style="background:var(--glucose-postmeal);border-radius:50%;"></span>餐後 / 睡前 / 隨機</span>
        <span class="legend-item"><span class="legend-swatch" style="background:rgba(15,118,110,0.12);border:1px solid rgba(15,118,110,0.28);"></span>理想區間 (70–140 mg/dL)</span>
      `;
    }

    if (data.length === 0) {
      area.innerHTML = `
        <div class="chart-empty">
          <strong>此區間尚無${isBp ? '血壓心跳' : '血糖'}紀錄</strong>
          <span>新增紀錄後，這裡會自動繪製每日多次量測的變化趨勢</span>
        </div>
      `;
      return;
    }

    const W = 600;
    const H = 228;
    const pad = { top: 18, right: 24, bottom: 34, left: 42 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    let minY, maxY;
    if (isBp) {
      const allVals = [];
      data.forEach((d) => {
        if (Number.isFinite(d.systolic)) allVals.push(d.systolic);
        if (Number.isFinite(d.diastolic)) allVals.push(d.diastolic);
        if (Number.isFinite(d.heartRate)) allVals.push(d.heartRate);
      });
      minY = Math.max(40, Math.floor((Math.min(...allVals, 60) - 10) / 10) * 10);
      maxY = Math.ceil((Math.max(...allVals, 140) + 10) / 10) * 10;
    } else {
      const allVals = data.map((d) => Number(d.glucoseMgDl || 0)).filter(Number.isFinite);
      minY = Math.max(40, Math.floor((Math.min(...allVals, 70) - 15) / 10) * 10);
      maxY = Math.ceil((Math.max(...allVals, 160) + 15) / 10) * 10;
    }

    const yScale = (v) => pad.top + plotH - ((v - minY) / (maxY - minY || 1)) * plotH;
    const xScale = (i) =>
      data.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (data.length - 1)) * plotW;

    // Reference band
    const bandTopVal = isBp ? 120 : 140;
    const bandBotVal = isBp ? 80 : 70;
    const bandY1 = yScale(Math.min(maxY, bandTopVal));
    const bandY2 = yScale(Math.max(minY, bandBotVal));

    // Horizontal grid lines (4 steps)
    const ticks = 4;
    let gridSvg = '';
    for (let i = 0; i <= ticks; i++) {
      const val = Math.round(minY + ((maxY - minY) * i) / ticks);
      const y = yScale(val);
      gridSvg += `
        <line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#ECEAE2" stroke-width="1" />
        <text x="${pad.left - 8}" y="${y + 4}" text-anchor="end" font-size="12" fill="#64748B">${val}</text>
      `;
    }

    // X-axis labels (up to 5 evenly spaced)
    let xAxisSvg = '';
    const maxLabels = Math.min(5, data.length);
    const labelIndices = new Set();
    if (data.length === 1) {
      labelIndices.add(0);
    } else {
      for (let i = 0; i < maxLabels; i++) {
        labelIndices.add(Math.round((i * (data.length - 1)) / (maxLabels - 1)));
      }
    }
    labelIndices.forEach((idx) => {
      const d = data[idx];
      const x = xScale(idx);
      xAxisSvg += `<text x="${x}" y="${H - 10}" text-anchor="middle" font-size="12" fill="#64748B">${formatShortDate(d.date)} ${d.time}</text>`;
    });

    const buildPath = (points) =>
      points
        .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
        .join(' ');

    let seriesSvg = '';
    let hitSvg = '';

    if (isBp) {
      const sysPts = data.map((d, i) => ({ x: xScale(i), y: yScale(d.systolic), d }));
      const diaPts = data.map((d, i) => ({ x: xScale(i), y: yScale(d.diastolic), d }));
      const hrPts = data
        .map((d, i) => (Number.isFinite(d.heartRate) ? { x: xScale(i), y: yScale(d.heartRate), d } : null))
        .filter(Boolean);

      if (data.length > 1) {
        if (hrPts.length > 1) {
          seriesSvg += `<path d="${buildPath(hrPts)}" fill="none" stroke="#6D5D9E" stroke-width="1.8" stroke-dasharray="4 4" stroke-linecap="round" opacity="0.8" />`;
        }
        seriesSvg += `<path d="${buildPath(diaPts)}" fill="none" stroke="#0F766E" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />`;
        seriesSvg += `<path d="${buildPath(sysPts)}" fill="none" stroke="#C84654" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />`;
      }

      data.forEach((d, i) => {
        const x = xScale(i);
        const yS = yScale(d.systolic);
        const yD = yScale(d.diastolic);
        seriesSvg += `<circle cx="${x}" cy="${yD}" r="4" fill="#FFFFFF" stroke="#0F766E" stroke-width="2.2" />`;
        seriesSvg += `<circle cx="${x}" cy="${yS}" r="4.3" fill="#FFFFFF" stroke="#C84654" stroke-width="2.4" />`;
        if (Number.isFinite(d.heartRate)) {
          seriesSvg += `<circle cx="${x}" cy="${yScale(d.heartRate)}" r="3" fill="#6D5D9E" />`;
        }
        hitSvg += `<circle class="chart-hit" data-idx="${i}" cx="${x}" cy="${yS}" r="14" fill="transparent" style="cursor:pointer;" />`;
      });
    } else {
      const glPts = data.map((d, i) => ({ x: xScale(i), y: yScale(d.glucoseMgDl), d }));
      if (data.length > 1) {
        seriesSvg += `<path d="${buildPath(glPts)}" fill="none" stroke="#94A3B8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />`;
      }
      data.forEach((d, i) => {
        const x = xScale(i);
        const y = yScale(d.glucoseMgDl);
        const isFasting = d.timing === '空腹' || d.timing === '餐前';
        const color = isFasting ? '#2B5E8C' : '#C26A1B';
        seriesSvg += `<circle cx="${x}" cy="${y}" r="4.8" fill="${color}" stroke="#FFFFFF" stroke-width="2" />`;
        hitSvg += `<circle class="chart-hit" data-idx="${i}" cx="${x}" cy="${y}" r="14" fill="transparent" style="cursor:pointer;" />`;
      });
    }

    area.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${isBp ? '血壓與心跳趨勢圖' : '血糖趨勢圖'}">
        <rect x="${pad.left}" y="${bandY1}" width="${plotW}" height="${Math.max(0, bandY2 - bandY1)}" fill="rgba(15, 118, 110, 0.08)" rx="4" />
        ${gridSvg}
        ${xAxisSvg}
        ${seriesSvg}
        ${hitSvg}
      </svg>
    `;

    const svgEl = area.querySelector('svg');
    const containerRect = () => $('chartContainer').getBoundingClientRect();

    svgEl.querySelectorAll('.chart-hit').forEach((circle) => {
      const showTip = () => {
        const idx = Number(circle.dataset.idx);
        const d = data[idx];
        const svgRect = svgEl.getBoundingClientRect();
        const cRect = containerRect();
        const cx = Number(circle.getAttribute('cx'));
        const cy = Number(circle.getAttribute('cy'));
        const leftPx = (cx / W) * svgRect.width + (svgRect.left - cRect.left);
        const topPx = (cy / H) * svgRect.height + (svgRect.top - cRect.top) - 10;

        if (isBp) {
          tooltip.innerHTML = `
            <div><strong>${escapeHtml(d.date)} ${escapeHtml(d.time)}</strong>${d.period ? ` · ${escapeHtml(d.period)}` : ''}</div>
            <div>血壓：<strong>${d.systolic}/${d.diastolic}</strong> mmHg${d.heartRate != null ? ` · 心跳 ${d.heartRate} bpm` : ''}</div>
          `;
        } else {
          tooltip.innerHTML = `
            <div><strong>${escapeHtml(d.date)} ${escapeHtml(d.time)}</strong> · ${escapeHtml(d.timing || '')}</div>
            <div>血糖：<strong>${d.glucoseMgDl}</strong> mg/dL (${d.glucoseMmol ?? mgToMmol(d.glucoseMgDl)} mmol/L)</div>
          `;
        }
        tooltip.style.left = `${Math.max(70, Math.min(cRect.width - 70, leftPx))}px`;
        tooltip.style.top = `${Math.max(36, topPx)}px`;
        tooltip.classList.add('visible');
      };

      circle.addEventListener('mouseenter', showTip);
      circle.addEventListener('click', showTip);
      circle.addEventListener('mouseleave', () => tooltip.classList.remove('visible'));
    });
  }

  // ===== Rendering: Daily Multi-Entry Timeline =====
  function renderTimeline() {
    const container = $('timelineContainer');
    const entries = [];

    if (state.timelineFilter === 'all' || state.timelineFilter === 'bp') {
      state.bpRecords.forEach((r) => entries.push({ type: 'bp', ...r }));
    }
    if (state.timelineFilter === 'all' || state.timelineFilter === 'glucose') {
      state.glucoseRecords.forEach((r) => entries.push({ type: 'glucose', ...r }));
    }

    const filtered = state.filterDate
      ? entries.filter((e) => e.date === state.filterDate)
      : entries;

    filtered.sort((a, b) => {
      const cmp = `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`);
      if (cmp !== 0) return cmp;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    const totalDays = new Set(filtered.map((e) => e.date)).size;
    $('timelineSubtitle').textContent =
      filtered.length > 0
        ? `共 ${filtered.length} 筆紀錄，橫跨 ${totalDays} 天（同日可記錄多筆）`
        : '依日期彙整，支援每日多筆明細檢視與修改';

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <h3>${state.filterDate ? `${escapeHtml(state.filterDate)} 沒有符合條件的紀錄` : '尚未有任何健康紀錄'}</h3>
          <p>請從左側輸入血壓、心跳或血糖數值，同一天可隨時新增多筆紀錄。</p>
        </div>
      `;
      return;
    }

    // Group by date
    const groups = new Map();
    filtered.forEach((item) => {
      if (!groups.has(item.date)) groups.set(item.date, []);
      groups.get(item.date).push(item);
    });

    let html = '';
    groups.forEach((dayEntries, dateStr) => {
      const bpItems = dayEntries.filter((i) => i.type === 'bp');
      const glItems = dayEntries.filter((i) => i.type === 'glucose');

      const avgParts = [];
      if (bpItems.length > 0) {
        const avgS = Math.round(bpItems.reduce((s, r) => s + Number(r.systolic), 0) / bpItems.length);
        const avgD = Math.round(bpItems.reduce((s, r) => s + Number(r.diastolic), 0) / bpItems.length);
        avgParts.push(`<span>平均血壓 <strong class="num">${avgS}/${avgD}</strong></span>`);
      }
      if (glItems.length > 0) {
        const avgG = Math.round(glItems.reduce((s, r) => s + Number(r.glucoseMgDl), 0) / glItems.length);
        avgParts.push(`<span>平均血糖 <strong class="num">${avgG}</strong> mg/dL</span>`);
      }

      const rowsHtml = dayEntries
        .map((item) => {
          const syncHtml = item.synced
            ? `<span class="sync-tag synced" title="已同步至 Google Sheet">● 已同步</span>`
            : `<span class="sync-tag local" title="僅儲存於本機，尚未同步">○ 待同步</span>`;

          if (item.type === 'bp') {
            const cls = classifyBp(Number(item.systolic), Number(item.diastolic));
            const hrHtml =
              item.heartRate != null && item.heartRate !== ''
                ? `<span class="entry-hr num">心跳 ${escapeHtml(item.heartRate)} bpm</span>`
                : '';
            const metaParts = [item.period, item.arm && item.arm !== '未指定' ? item.arm : ''].filter(Boolean);

            return `
              <div class="entry-row">
                <div class="entry-time-col">
                  <span class="entry-time num">${escapeHtml(item.time)}</span>
                  <span class="entry-type-tag bp">血壓</span>
                </div>
                <div class="entry-body">
                  <div class="entry-primary-line">
                    <span class="entry-reading num">${escapeHtml(item.systolic)}/${escapeHtml(item.diastolic)}<small>mmHg</small></span>
                    ${hrHtml}
                    <span class="status-badge status-${cls.level}">${escapeHtml(item.category || cls.label)}</span>
                  </div>
                  <div class="entry-meta-line">
                    ${metaParts.length ? `<span>${escapeHtml(metaParts.join(' · '))}</span>` : ''}
                    ${item.note ? `<span class="entry-note">「${escapeHtml(item.note)}」</span>` : ''}
                    ${syncHtml}
                  </div>
                </div>
                <div class="entry-actions">
                  <button type="button" class="icon-btn edit-entry-btn" data-type="bp" data-id="${escapeHtml(item.id)}" title="編輯紀錄" aria-label="編輯血壓紀錄">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  </button>
                  <button type="button" class="icon-btn delete delete-entry-btn" data-type="bp" data-id="${escapeHtml(item.id)}" title="刪除紀錄" aria-label="刪除血壓紀錄">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                  </button>
                </div>
              </div>
            `;
          } else {
            const cls = classifyGlucose(Number(item.glucoseMgDl), item.timing);
            const mmol = item.glucoseMmol ?? mgToMmol(Number(item.glucoseMgDl));
            return `
              <div class="entry-row">
                <div class="entry-time-col">
                  <span class="entry-time num">${escapeHtml(item.time)}</span>
                  <span class="entry-type-tag glucose">血糖</span>
                </div>
                <div class="entry-body">
                  <div class="entry-primary-line">
                    <span class="entry-reading num">${escapeHtml(item.glucoseMgDl)}<small>mg/dL</small></span>
                    <span class="entry-hr num">${escapeHtml(mmol)} mmol/L</span>
                    <span class="status-badge status-${cls.level}">${escapeHtml(item.status || cls.label)}</span>
                  </div>
                  <div class="entry-meta-line">
                    ${item.timing ? `<span>${escapeHtml(item.timing)}</span>` : ''}
                    ${item.note ? `<span class="entry-note">「${escapeHtml(item.note)}」</span>` : ''}
                    ${syncHtml}
                  </div>
                </div>
                <div class="entry-actions">
                  <button type="button" class="icon-btn edit-entry-btn" data-type="glucose" data-id="${escapeHtml(item.id)}" title="編輯紀錄" aria-label="編輯血糖紀錄">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  </button>
                  <button type="button" class="icon-btn delete delete-entry-btn" data-type="glucose" data-id="${escapeHtml(item.id)}" title="刪除紀錄" aria-label="刪除血糖紀錄">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                  </button>
                </div>
              </div>
            `;
          }
        })
        .join('');

      html += `
        <article class="day-group">
          <header class="day-header">
            <div class="day-title">
              <span>${escapeHtml(formatDisplayDate(dateStr))}</span>
              <span class="day-count-tag">${dayEntries.length} 筆</span>
            </div>
            <div class="day-averages">${avgParts.join('')}</div>
          </header>
          <div class="entry-list">${rowsHtml}</div>
        </article>
      `;
    });

    container.innerHTML = html;

    container.querySelectorAll('.edit-entry-btn').forEach((btn) => {
      btn.addEventListener('click', () => startEditing(btn.dataset.type, btn.dataset.id));
    });
    container.querySelectorAll('.delete-entry-btn').forEach((btn) => {
      btn.addEventListener('click', () => deleteRecord(btn.dataset.type, btn.dataset.id));
    });
  }

  function renderAll() {
    renderHeaderSyncStatus();
    renderTodaySummary();
    renderChart();
    renderTimeline();
  }

  // ===== CSV Export =====
  function csvCell(val) {
    const str = String(val == null ? '' : val);
    return `"${str.replace(/"/g, '""')}"`;
  }

  function downloadCsv(filename, headers, rows) {
    const lines = [headers.map(csvCell).join(',')];
    rows.forEach((row) => lines.push(row.map(csvCell).join(',')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportAllCsv() {
    if (state.bpRecords.length === 0 && state.glucoseRecords.length === 0) {
      showToast('目前沒有可匯出的紀錄', 'warning');
      return;
    }
    const today = getLocalDateStr();
    if (state.bpRecords.length > 0) {
      const sortedBp = [...state.bpRecords].sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
      downloadCsv(
        `血壓心跳紀錄_${today}.csv`,
        ['紀錄ID', '日期', '時間', '時段', '收縮壓 (mmHg)', '舒張壓 (mmHg)', '心跳 (bpm)', '測量手臂', '血壓分級', '備註', '更新時間'],
        sortedBp.map((r) => [r.id, r.date, r.time, r.period, r.systolic, r.diastolic, r.heartRate ?? '', r.arm, r.category, r.note, r.updatedAt])
      );
    }
    if (state.glucoseRecords.length > 0) {
      const sortedGl = [...state.glucoseRecords].sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
      downloadCsv(
        `血糖紀錄_${today}.csv`,
        ['紀錄ID', '日期', '時間', '測量時機', '血糖 (mg/dL)', '血糖 (mmol/L)', '血糖狀態', '備註', '更新時間'],
        sortedGl.map((r) => [r.id, r.date, r.time, r.timing, r.glucoseMgDl, r.glucoseMmol ?? mgToMmol(r.glucoseMgDl), r.status, r.note, r.updatedAt])
      );
    }
    showToast('已匯出 CSV 檔案（UTF-8 格式，可直接於 Excel / Google Sheet 開啟）', 'success');
  }

  // ===== Sync Modal =====
  function openSyncModal() {
    $('appsScriptUrlInput').value = state.config.appsScriptUrl || '';
    $('sheetUrlInput').value = state.config.sheetUrl || '';
    $('apiTokenInput').value = state.config.apiToken || '';
    $('connectionStatusBox').classList.add('hidden');
    $('syncModalBackdrop').classList.add('open');
    $('syncModalBackdrop').setAttribute('aria-hidden', 'false');
  }

  function closeSyncModal() {
    $('syncModalBackdrop').classList.remove('open');
    $('syncModalBackdrop').setAttribute('aria-hidden', 'true');
  }

  function showModalStatus(msg, kind = 'info') {
    const box = $('connectionStatusBox');
    box.textContent = msg;
    box.className = `connection-status-msg ${kind}`;
    box.classList.remove('hidden');
  }

  async function loadGasCodePreview() {
    try {
      const resp = await fetch('./google-apps-script/Code.gs');
      if (resp.ok) {
        state.gasCodeText = await resp.text();
        $('gasCodePreview').textContent = state.gasCodeText;
        return;
      }
    } catch (_) {}
    $('gasCodePreview').textContent = '// 請直接至 GitHub 專案中的 google-apps-script/Code.gs 複製完整程式碼';
  }

  function bindEvents() {
    // Mode switch
    document.querySelectorAll('.segmented-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.editing) cancelEditing(false);
        setMode(btn.dataset.mode);
      });
    });

    // Quick now button
    $('setNowBtn').addEventListener('click', () => {
      setFormToNow();
      showToast('已更新為現在日期與時間', 'info');
    });

    // Quick moment chips
    document.querySelectorAll('#momentChips .chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        clearActiveChips();
        chip.classList.add('active');
        if (chip.dataset.period) $('bpPeriodSelect').value = chip.dataset.period;
        if (chip.dataset.timing) $('glucoseTimingSelect').value = chip.dataset.timing;
        updateLiveFeedback();
      });
    });

    // Glucose unit toggle
    $('glucoseUnitToggle').addEventListener('click', () => {
      const input = $('glucoseInput');
      const val = parseFloat(input.value);
      if (state.glucoseUnit === 'mgdl') {
        state.glucoseUnit = 'mmol';
        $('glucoseUnitToggle').textContent = '單位：mmol/L';
        $('glucoseUnitLabel').textContent = 'mmol/L';
        input.placeholder = '5.3';
        input.max = '36';
        input.min = '1';
        if (Number.isFinite(val) && val > 0) input.value = mgToMmol(val);
      } else {
        state.glucoseUnit = 'mgdl';
        $('glucoseUnitToggle').textContent = '單位：mg/dL';
        $('glucoseUnitLabel').textContent = 'mg/dL';
        input.placeholder = '95';
        input.max = '600';
        input.min = '20';
        if (Number.isFinite(val) && val > 0) input.value = mmolToMg(val);
      }
      updateLiveFeedback();
    });

    // Live feedback listeners
    ['systolicInput', 'diastolicInput', 'heartRateInput', 'glucoseInput', 'glucoseTimingSelect'].forEach((id) => {
      $(id).addEventListener('input', updateLiveFeedback);
      $(id).addEventListener('change', updateLiveFeedback);
    });

    // Form submit & cancel edit
    $('recordForm').addEventListener('submit', handleFormSubmit);
    $('cancelEditBtn').addEventListener('click', () => cancelEditing(true));

    // Chart tabs & range
    $('chartTabBp').addEventListener('click', () => {
      state.chartType = 'bp';
      $('chartTabBp').classList.add('active');
      $('chartTabGlucose').classList.remove('active');
      renderChart();
    });
    $('chartTabGlucose').addEventListener('click', () => {
      state.chartType = 'glucose';
      $('chartTabGlucose').classList.add('active');
      $('chartTabBp').classList.remove('active');
      renderChart();
    });

    document.querySelectorAll('.range-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.chartRange = btn.dataset.range;
        document.querySelectorAll('.range-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderChart();
      });
    });

    // Timeline filter tabs & date picker
    document.querySelectorAll('.filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.timelineFilter = btn.dataset.filter;
        document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderTimeline();
      });
    });

    $('filterDateInput').addEventListener('change', (e) => {
      state.filterDate = e.target.value;
      $('clearDateFilterBtn').classList.toggle('hidden', !state.filterDate);
      renderTimeline();
    });
    $('clearDateFilterBtn').addEventListener('click', () => {
      state.filterDate = '';
      $('filterDateInput').value = '';
      $('clearDateFilterBtn').classList.add('hidden');
      renderTimeline();
    });

    // Header actions
    $('openSyncModalBtn').addEventListener('click', openSyncModal);
    $('closeSyncModalBtn').addEventListener('click', closeSyncModal);
    $('syncModalBackdrop').addEventListener('click', (e) => {
      if (e.target === $('syncModalBackdrop')) closeSyncModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('syncModalBackdrop').classList.contains('open')) {
        closeSyncModal();
      }
    });

    $('quickSyncBtn').addEventListener('click', () => runFullBidirectionalSync(false));
    $('exportCsvBtn').addEventListener('click', exportAllCsv);

    // Modal buttons
    $('saveAndTestSyncBtn').addEventListener('click', async () => {
      const apiUrl = $('appsScriptUrlInput').value.trim();
      const sheetUrl = $('sheetUrlInput').value.trim();
      const token = $('apiTokenInput').value.trim();

      state.config.appsScriptUrl = apiUrl;
      state.config.sheetUrl = sheetUrl;
      state.config.apiToken = token;
      saveState();
      renderHeaderSyncStatus();

      if (!apiUrl) {
        showModalStatus('已清除 Apps Script 網址，目前改為僅本機儲存模式。', 'info');
        return;
      }

      showModalStatus('正在測試與 Google Sheet 的連線…', 'info');
      try {
        const res = await callAppsScriptGet('ping');
        if (res.sheetName) state.config.sheetName = res.sheetName;
        if (res.sheetUrl && !state.config.sheetUrl) {
          state.config.sheetUrl = res.sheetUrl;
          $('sheetUrlInput').value = res.sheetUrl;
        }
        saveState();
        renderHeaderSyncStatus();
        showModalStatus(
          `連線成功！試算表「${res.sheetName || '健康紀錄'}」目前已有 ${res.bpCount} 筆血壓心跳、${res.glucoseCount} 筆血糖紀錄。`,
          'ok'
        );
      } catch (err) {
        showModalStatus(
          `連線失敗：${err.message}。請確認網址結尾為 /exec，且 Apps Script 部署權限已設為「所有人」。`,
          'err'
        );
      }
    });

    $('fullSyncNowBtn').addEventListener('click', async () => {
      state.config.appsScriptUrl = $('appsScriptUrlInput').value.trim();
      state.config.sheetUrl = $('sheetUrlInput').value.trim();
      state.config.apiToken = $('apiTokenInput').value.trim();
      saveState();

      if (!state.config.appsScriptUrl) {
        showModalStatus('請先輸入 Google Apps Script 網頁應用程式網址。', 'err');
        return;
      }
      showModalStatus('正在進行雙向同步（上傳本機待同步紀錄並拉取最新資料）…', 'info');
      const ok = await runFullBidirectionalSync(true);
      if (ok) {
        showModalStatus(
          `雙向同步完成！目前共有 ${state.bpRecords.length} 筆血壓心跳、${state.glucoseRecords.length} 筆血糖紀錄。`,
          'ok'
        );
      } else {
        showModalStatus('同步失敗，請確認網路狀態、Apps Script 網址與金鑰設定。', 'err');
      }
    });

    $('copyConfigLinkBtn').addEventListener('click', async () => {
      const api = $('appsScriptUrlInput').value.trim();
      const sheet = $('sheetUrlInput').value.trim();
      const token = $('apiTokenInput').value.trim();
      if (!api) {
        showModalStatus('請先填入 Apps Script 網址再產生快速匯入連結。', 'err');
        return;
      }
      const payload = JSON.stringify({ api, sheet, token });
      const encoded = btoa(unescape(encodeURIComponent(payload)));
      const shareUrl = `${window.location.origin}${window.location.pathname}#cfg=${encodeURIComponent(encoded)}`;
      try {
        await navigator.clipboard.writeText(shareUrl);
        showModalStatus('已複製專屬匯入連結！在手機瀏覽器開啟此連結即可自動帶入您的 Google Sheet 設定。', 'ok');
      } catch (_) {
        window.prompt('請複製以下專屬連結，在手機開啟即可自動匯入設定：', shareUrl);
      }
    });

    $('copyGasCodeBtn').addEventListener('click', async () => {
      const text = state.gasCodeText || $('gasCodePreview').textContent;
      try {
        await navigator.clipboard.writeText(text);
        showToast('已複製 Code.gs 完整程式碼', 'success');
      } catch (_) {
        showToast('複製失敗，請手動選取複製', 'warning');
      }
    });
  }

  // ===== Bootstrap =====
  function init() {
    loadState();
    const imported = importConfigFromUrlHash();
    setFormToNow();
    setMode('bp');
    bindEvents();
    loadGasCodePreview();
    renderAll();

    if (imported) {
      showToast('已自動匯入 Google Sheet 同步設定，正在同步資料…', 'success');
      runFullBidirectionalSync(true).then((ok) => {
        if (ok) showToast('已從 Google Sheet 載入最新紀錄', 'success');
      });
    } else if (state.config.appsScriptUrl) {
      // 背景自動同步最新紀錄
      runFullBidirectionalSync(true);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
