/**
 * 血壓、心跳與血糖健康紀錄 — Google Apps Script 同步腳本
 *
 * 使用方式：
 * 1. 開啟您的「血壓心跳與血糖健康紀錄」Google Sheet
 * 2. 點選上方選單「擴充功能」→「Apps Script」
 * 3. 將此檔案內容完整貼入 Code.gs 並儲存
 * 4. 點選右上角「部署」→「新增部署作業」→ 類型選擇「網頁應用程式」
 *    - 執行身分：我
 *    - 誰可以存取：所有人（若需額外保護，可於下方設定 API_TOKEN）
 * 5. 複製產生的網頁應用程式網址 (https://script.google.com/macros/s/.../exec)
 *    貼回健康紀錄 Web App 的「Google Sheet 同步設定」即可完成！
 */

// 選填：若想增加 API 存取保護，請在此設定一組自訂密碼，並於 Web App 設定中填入相同密碼；留空則不驗證。
const API_TOKEN = '';

const SHEET_CONFIG = {
  bp: {
    name: '血壓心跳',
    headers: [
      '紀錄ID',
      '日期',
      '時間',
      '時段',
      '收縮壓 (mmHg)',
      '舒張壓 (mmHg)',
      '心跳 (bpm)',
      '測量手臂',
      '血壓分級',
      '備註',
      '更新時間',
    ],
  },
  glucose: {
    name: '血糖',
    headers: [
      '紀錄ID',
      '日期',
      '時間',
      '測量時機',
      '血糖 (mg/dL)',
      '血糖 (mmol/L)',
      '血糖狀態',
      '備註',
      '更新時間',
    ],
  },
};

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!verifyToken_(params.token)) {
      return jsonResponse_({ ok: false, error: '金鑰驗證失敗，請確認同步密碼是否正確。' });
    }

    const action = params.action || 'ping';
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const bpSheet = getOrCreateSheet_(ss, SHEET_CONFIG.bp);
    const glucoseSheet = getOrCreateSheet_(ss, SHEET_CONFIG.glucose);

    if (action === 'ping') {
      return jsonResponse_({
        ok: true,
        sheetName: ss.getName(),
        sheetUrl: ss.getUrl(),
        bpCount: Math.max(0, bpSheet.getLastRow() - 1),
        glucoseCount: Math.max(0, glucoseSheet.getLastRow() - 1),
        serverTime: new Date().toISOString(),
      });
    }

    if (action === 'list') {
      return jsonResponse_({
        ok: true,
        sheetName: ss.getName(),
        sheetUrl: ss.getUrl(),
        bp: readBpRecords_(bpSheet),
        glucose: readGlucoseRecords_(glucoseSheet),
        serverTime: new Date().toISOString(),
      });
    }

    return jsonResponse_({ ok: false, error: '未知的 GET 動作: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);

    const raw = (e && e.postData && e.postData.contents) || '{}';
    const payload = JSON.parse(raw);

    if (!verifyToken_(payload.token)) {
      return jsonResponse_({ ok: false, error: '金鑰驗證失敗，請確認同步密碼是否正確。' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const bpSheet = getOrCreateSheet_(ss, SHEET_CONFIG.bp);
    const glucoseSheet = getOrCreateSheet_(ss, SHEET_CONFIG.glucose);
    const action = payload.action || 'upsert';

    if (action === 'upsert') {
      const recordType = payload.recordType;
      const record = payload.record;
      if (!record || !record.id) {
        return jsonResponse_({ ok: false, error: '缺少紀錄資料或紀錄ID。' });
      }
      if (recordType === 'bp') {
        upsertRow_(bpSheet, bpToRow_(record));
        sortSheetChronologically_(bpSheet);
      } else if (recordType === 'glucose') {
        upsertRow_(glucoseSheet, glucoseToRow_(record));
        sortSheetChronologically_(glucoseSheet);
      } else {
        return jsonResponse_({ ok: false, error: '不支援的紀錄類型: ' + recordType });
      }
      return jsonResponse_({ ok: true, id: record.id, serverTime: new Date().toISOString() });
    }

    if (action === 'batchUpsert') {
      const bpList = Array.isArray(payload.bp) ? payload.bp : [];
      const glucoseList = Array.isArray(payload.glucose) ? payload.glucose : [];
      const deletes = Array.isArray(payload.deletes) ? payload.deletes : [];

      deletes.forEach(function (item) {
        if (item && item.id) {
          if (item.recordType === 'bp') deleteById_(bpSheet, item.id);
          if (item.recordType === 'glucose') deleteById_(glucoseSheet, item.id);
        }
      });

      bpList.forEach(function (rec) {
        if (rec && rec.id) upsertRow_(bpSheet, bpToRow_(rec));
      });
      glucoseList.forEach(function (rec) {
        if (rec && rec.id) upsertRow_(glucoseSheet, glucoseToRow_(rec));
      });

      if (bpList.length > 0) sortSheetChronologically_(bpSheet);
      if (glucoseList.length > 0) sortSheetChronologically_(glucoseSheet);

      return jsonResponse_({
        ok: true,
        syncedBp: bpList.length,
        syncedGlucose: glucoseList.length,
        deletedCount: deletes.length,
        bp: readBpRecords_(bpSheet),
        glucose: readGlucoseRecords_(glucoseSheet),
        sheetName: ss.getName(),
        sheetUrl: ss.getUrl(),
        serverTime: new Date().toISOString(),
      });
    }

    if (action === 'delete') {
      const recordType = payload.recordType;
      const id = payload.id;
      if (!id) {
        return jsonResponse_({ ok: false, error: '缺少紀錄ID。' });
      }
      let deleted = false;
      if (recordType === 'bp') {
        deleted = deleteById_(bpSheet, id);
      } else if (recordType === 'glucose') {
        deleted = deleteById_(glucoseSheet, id);
      } else {
        return jsonResponse_({ ok: false, error: '不支援的紀錄類型: ' + recordType });
      }
      return jsonResponse_({ ok: true, deleted: deleted, id: id });
    }

    return jsonResponse_({ ok: false, error: '未知的 POST 動作: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    try {
      lock.releaseLock();
    } catch (_) {}
  }
}

function verifyToken_(token) {
  if (!API_TOKEN) return true;
  return String(token || '') === String(API_TOKEN);
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function getOrCreateSheet_(ss, config) {
  let sheet = ss.getSheetByName(config.name);
  if (!sheet) {
    sheet = ss.insertSheet(config.name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(config.headers);
    const headerRange = sheet.getRange(1, 1, 1, config.headers.length);
    headerRange.setBackground('#0F766E');
    headerRange.setFontColor('#FFFFFF');
    headerRange.setFontWeight('bold');
    headerRange.setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function bpToRow_(rec) {
  return [
    String(rec.id || ''),
    String(rec.date || ''),
    String(rec.time || ''),
    String(rec.period || ''),
    rec.systolic !== '' && rec.systolic != null ? Number(rec.systolic) : '',
    rec.diastolic !== '' && rec.diastolic != null ? Number(rec.diastolic) : '',
    rec.heartRate !== '' && rec.heartRate != null ? Number(rec.heartRate) : '',
    String(rec.arm || ''),
    String(rec.category || ''),
    String(rec.note || ''),
    String(rec.updatedAt || new Date().toISOString()),
  ];
}

function glucoseToRow_(rec) {
  const mg = rec.glucoseMgDl !== '' && rec.glucoseMgDl != null ? Number(rec.glucoseMgDl) : '';
  const mmol =
    rec.glucoseMmol !== '' && rec.glucoseMmol != null
      ? Number(rec.glucoseMmol)
      : mg !== ''
      ? Math.round((mg / 18.0182) * 10) / 10
      : '';
  return [
    String(rec.id || ''),
    String(rec.date || ''),
    String(rec.time || ''),
    String(rec.timing || ''),
    mg,
    mmol,
    String(rec.status || ''),
    String(rec.note || ''),
    String(rec.updatedAt || new Date().toISOString()),
  ];
}

function upsertRow_(sheet, rowValues) {
  const id = String(rowValues[0]);
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === id) {
        sheet.getRange(i + 2, 1, 1, rowValues.length).setValues([rowValues]);
        // 保持日期與時間欄位為純文字格式，避免時區自動轉換跑掉
        sheet.getRange(i + 2, 2, 1, 2).setNumberFormat('@');
        return;
      }
    }
  }
  const newRow = lastRow + 1;
  sheet.getRange(newRow, 2, 1, 2).setNumberFormat('@');
  sheet.getRange(newRow, 1, 1, rowValues.length).setValues([rowValues]);
}

function deleteById_(sheet, id) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === String(id)) {
      sheet.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}

function sortSheetChronologically_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 2) return;
  const range = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn());
  // 依日期(欄2)與時間(欄3)由新到舊排序
  range.sort([
    { column: 2, ascending: false },
    { column: 3, ascending: false },
  ]);
}

function formatDateCell_(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val)) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return String(val).trim();
}

function formatTimeCell_(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val)) {
    return Utilities.formatDate(val, Session.getScriptTimeZone(), 'HH:mm');
  }
  return String(val).trim();
}

function readBpRecords_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, SHEET_CONFIG.bp.headers.length).getValues();
  const display = sheet.getRange(2, 1, lastRow - 1, 3).getDisplayValues();
  const records = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const id = String(display[i][0] || row[0] || '').trim();
    if (!id) continue;
    records.push({
      id: id,
      date: formatDateCell_(row[1]) || display[i][1],
      time: formatTimeCell_(row[2]) || display[i][2],
      period: String(row[3] || ''),
      systolic: row[4] !== '' ? Number(row[4]) : null,
      diastolic: row[5] !== '' ? Number(row[5]) : null,
      heartRate: row[6] !== '' ? Number(row[6]) : null,
      arm: String(row[7] || ''),
      category: String(row[8] || ''),
      note: String(row[9] || ''),
      updatedAt: String(row[10] || ''),
      synced: true,
    });
  }
  return records;
}

function readGlucoseRecords_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, SHEET_CONFIG.glucose.headers.length).getValues();
  const display = sheet.getRange(2, 1, lastRow - 1, 3).getDisplayValues();
  const records = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const id = String(display[i][0] || row[0] || '').trim();
    if (!id) continue;
    records.push({
      id: id,
      date: formatDateCell_(row[1]) || display[i][1],
      time: formatTimeCell_(row[2]) || display[i][2],
      timing: String(row[3] || ''),
      glucoseMgDl: row[4] !== '' ? Number(row[4]) : null,
      glucoseMmol: row[5] !== '' ? Number(row[5]) : null,
      status: String(row[6] || ''),
      note: String(row[7] || ''),
      updatedAt: String(row[8] || ''),
      synced: true,
    });
  }
  return records;
}
