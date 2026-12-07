/* ==========================================================================
   存錢筒 — 應用程式邏輯

   資料流：本機是操作的即時真相，Google 試算表是同步目標。
   每筆變更先寫進本機（畫面立刻更新），再排隊送上試算表；
   沒網路時就留在佇列裡，等有網路自動補送。

   金額一律台幣。ETF 是台股，基金是台幣計價（計價幣別 TWD、匯率 1），
   所以整個 App 沒有任何匯率換算。
   ========================================================================== */

'use strict';

/* ---------- 常數 ---------- */

/** 改動 www/ 的內容時跟 sw.js 的 VERSION 一起加號，設定頁看得到，用來確認手機拿到的是不是新版 */
const APP_VERSION = 'v38';

/**
 * 後端最後一次「真的需要重新部署」的版本。
 *
 * 只改前端的版本不該連帶要求重貼 Code.gs —— 兩邊版號要求完全相等的話，
 * 每次前端小改版都會冒出「後端版本不符」，久了就沒人理那個警告了。
 * 只有動到 Code.gs 的邏輯或欄位時，才把這個數字提上來。
 */
const REQUIRED_API_VERSION = 'v16';

const LS = {
  apiUrl: 'pb.apiUrl',
  secret: 'pb.secret',
  lastSync: 'pb.lastSync',
  theme: 'pb.theme',
  fields: 'pb.fields',    // 持股頁要顯示哪些資訊，只存在這台裝置
  excludeFee: 'pb.excludeFee',
  reportSplit: 'pb.reportSplit',
  privacy: 'pb.privacy',  // 遮金額只存在這台裝置
  ledger: 'pb.ledger',    // 明細頁的期間與篩選
  apiVersion: 'pb.apiVersion',
  pdfPasswords: 'pb.pdfPasswords',  // 對帳單 PDF 的密碼，勾了「記住」才存，只在這台裝置
  etfDividends: 'pb.etfDividends',  // 證交所的 ETF 配息公告快取（公開資料，只存在這台裝置）
  fundDividends: 'pb.fundDividends', // 鉅亨網的基金配息紀錄快取（同上）
  reportBlocks: 'pb.reportBlocks',  // 報表頁顯示哪些區塊、怎麼排，只存在這台裝置
  data: 'pb.',            // pb.instruments、pb.trades …
};

/**
 * 展開後那行小字要顯示哪些單價資訊。
 *
 * 投入、現值、配息、損益已經固定在損益拆解裡，不放進來讓人勾 ——
 * 那些是主結構，關掉的話拆解就不成立了。
 */
const HOLDING_FIELDS = [
  { key: 'avg', label: '平均成本', hint: '每單位' },
  { key: 'price', label: '現價／淨值', hint: '' },
  { key: 'rate', label: '匯率', hint: '美元計價才有' },
  // 集中度看的是「押了多少在這檔上」，所以基金的單筆與定期定額要合起來算
  { key: 'share', label: '佔比', hint: '這檔占總市值多少' },
  // 賺賠預設不出現。金額和百分比分開勾——那個百分比含配息，跟券商的算法不一樣
  { key: 'pl', label: '賺賠金額', hint: '含配息' },
  { key: 'plpct', label: '報酬率', hint: '含配息，會比券商高' },
];

const DEFAULT_FIELDS = ['avg', 'price', 'rate'];

/**
 * 報表頁的區塊（對應 index.html 裡的 data-block），陣列順序就是預設排法。
 * 以後加新區塊只要加在這裡：排過順序的人，新的會自動接在最後面、預設顯示。
 */
const REPORT_BLOCKS = [
  { key: 'div', label: '配息', hint: '全年累積、平均每月' },
  { key: 'chart', label: '每月配息', hint: '長條圖' },
  { key: 'divcal', label: '配息行事曆', hint: 'ETF 與基金' },
  { key: 'balance', label: '帳戶餘額', hint: '' },
  { key: 'pl', label: '投入與損益', hint: '' },
  { key: 'pie', label: '投入佔比', hint: '圓餅' },
];

/** 明細頁的期間快捷 */
const LEDGER_RANGES = ['recent6', 'recent12', 'year', 'all', 'custom'];

/**
 * 明細頁「看什麼」的三種。
 * 入金出金不在這裡 —— 它沒有標的也沒有型態，ETF／基金 分開看時只能靠帳戶歸邊，
 * 跟這三種不是同一個層級的東西，混在同一排會讓人以為它也吃型態篩選。
 */
const LEDGER_KINDS = [
  { key: 'buy', label: '買進' },
  { key: 'sell', label: '賣出' },
  { key: 'dividend', label: '配息' },
];

/** 一次最多列這麼多筆 */
const LEDGER_LIMIT = 300;

/** 五張表的名字，同步與本機儲存都照這個順序跑 */
const ENTITIES = ['instruments', 'trades', 'dividends', 'cashflows', 'prices'];

/** 期初持有的日期特殊值。排序時當成最早，年度統計時整筆略過 */
const PRE = 'PRE2025';
const PRE_LABEL = '2025 之前';

const ETF = 'ETF';
const FUND = '基金';

const BUY = '買進';
const SELL = '賣出';

const ACCOUNT_OF = { [ETF]: '券商', [FUND]: '基金' };

const MONTH_LABELS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];

/* ---------- 狀態 ---------- */

const state = {
  instruments: [],
  trades: [],
  dividends: [],
  cashflows: [],
  prices: [],

  apiUrl: '',
  secret: '',
  lastSync: null,
  apiVersion: '',        // 後端回報的版本，用來確認 Code.gs 有沒有重新部署
  syncing: false,
  lastError: null,

  theme: 'light',
  page: 'record',
  category: null,        // 記錄頁選中的 ETF / 基金
  reportYear: null,
  showClosed: false,     // 持股頁的「已出清」是否展開
  showAllRecent: false,  // 首頁的最近紀錄是否展開全部
  fields: DEFAULT_FIELDS.slice(),   // 持股卡片顯示哪些資訊
  excludeFee: false,     // 投入成本要不要把手續費算進去
  reportSplit: false,    // 報表頁：合計，或 ETF／基金 分開看
  privacy: false,        // 遮住金額，把畫面拿給別人看的時候用

  // 明細頁的篩選，整包存在這台裝置
  ledger: {
    range: 'year',       // recent6 / recent12 / year / all / custom
    from: '',            // 'YYYY-MM'，自訂期間才用
    to: '',
    kinds: ['buy', 'sell', 'dividend'],
    styles: ['小額', '單筆'],
    split: false,
  },
  detailId: null,        // 正在看明細的標的
  detailFilter: 'all',
  returnToDetail: null,  // 關掉編輯面板後要回到哪一檔的明細
  returnToImport: false, // 從 PDF 匯入清單點進表單的話，關掉之後回清單
  etfDiv: { fetchedAt: '', byCode: {} },   // ETF 配息公告：{ 代號: [{ exDate, recordDate, payDate, perUnit }] }
  fundDiv: { fetchedAt: '', byNavId: {} }, // 基金配息紀錄：{ 淨值代碼: [{ recordDate, exDate, perUnit }] }
  reportBlocks: { order: [], hidden: [] },   // 報表頁：區塊順序與隱藏的區塊
  detailScroll: 0,       // 明細列表捲到哪，返回時停回原位
  expanded: new Set(),   // 持股頁展開了哪幾檔

  editing: null,         // { entity, id } 正在編輯的紀錄
  draft: {},             // 表單暫存：category、action、unit、style…
  quick: { instrumentId: null, category: null },   // 「記一筆」面板選到哪
};

/* ==========================================================================
   小工具
   ========================================================================== */

const $ = (id) => document.getElementById(id);

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function thisYear() {
  return new Date().getFullYear();
}

/** 日期字串的排序鍵。期初排在所有日期之前 */
function sortKey(date) {
  return date === PRE ? '0000-00-00' : String(date || '');
}

/** 'YYYY-MM-DD' → 年份數字；期初或空值回 null */
function yearOf(date) {
  if (!date || date === PRE) return null;
  const y = Number(String(date).slice(0, 4));
  return y || null;
}

function monthOf(date) {
  if (!date || date === PRE) return null;
  const m = Number(String(date).slice(5, 7));
  return m || null;
}

/** 今年省略年份，期初顯示「2025 之前」 */
function fmtDate(date) {
  if (!date) return '';
  if (date === PRE) return PRE_LABEL;
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  if (!y || !m || !d) return date;
  return y === thisYear() ? `${m}/${d}` : `${y}/${m}/${d}`;
}

/** 使用者可能連逗號一起貼上來，也可能留空 */
function parseNum(value) {
  if (value === null || value === undefined) return 0;
  const n = Number(String(value).replace(/[,\s$]/g, ''));
  return isFinite(n) ? n : 0;
}

/**
 * 遮住金額時的替身。
 *
 * 遮蔽做在格式化這一層，不是用 CSS 蓋——只要是經過 fmtMoney 出去的數字就一定遮得到，
 * 不會因為哪個畫面忘了加 class 而漏掉一個地方。位數也不會從寬度洩漏出去。
 */
const MASK = '$•••';

function fmtMoney(n, { sign = false } = {}) {
  if (state.privacy) return MASK;
  const v = Math.round(Number(n) || 0);
  const text = '$' + Math.abs(v).toLocaleString('en-US');
  if (v < 0) return '−' + text;
  return sign && v > 0 ? '+' + text : text;
}

/** 圖表上的小標籤，位數太多會擠成一團，所以上萬就縮寫 */
function fmtShort(n) {
  const v = Math.round(Number(n) || 0);
  if (!v) return '';
  if (state.privacy) return '•••';
  if (Math.abs(v) >= 10000) {
    const w = v / 10000;
    return (Math.abs(w) >= 10 ? Math.round(w) : w.toFixed(1).replace(/\.0$/, '')) + '萬';
  }
  return v.toLocaleString('en-US');
}

/** 小數位數不固定：淨值 42.85、每單位配息 0.0855，都要保留原樣 */
function fmtNum(n, max = 4) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US', { maximumFractionDigits: max });
}

/** ETF 整張顯示「3 張」，畸零股顯示股數；基金一律單位數 */
function fmtQty(type, qty) {
  const v = Number(qty) || 0;
  if (type === FUND) return fmtNum(v, 4) + ' 單位';
  if (v >= 1000 && v % 1000 === 0) return fmtNum(v / 1000, 2) + ' 張';
  return fmtNum(v, 0) + ' 股';
}

/** 'v16' → 16。認不出來的（例如舊版回報的空字串）當成 0，也就是最舊 */
function versionNumber(v) {
  return Number(String(v || '').replace(/\D/g, '')) || 0;
}

/** ISO 時間戳 → 「9/9 09:05」，給「上次更新」用 */
function fmtStamp(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('is-open'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('is-open');
    setTimeout(() => { el.hidden = true; }, 220);
  }, 2400);
}

/* ==========================================================================
   本機儲存
   ========================================================================== */

function loadLocal() {
  try {
    state.apiUrl = localStorage.getItem(LS.apiUrl) || '';
    state.secret = localStorage.getItem(LS.secret) || '';
    state.lastSync = localStorage.getItem(LS.lastSync) || null;
    state.theme = localStorage.getItem(LS.theme) || 'light';
    state.apiVersion = localStorage.getItem(LS.apiVersion) || '';
    state.excludeFee = localStorage.getItem(LS.excludeFee) === '1';
    state.reportSplit = localStorage.getItem(LS.reportSplit) === '1';
    state.privacy = localStorage.getItem(LS.privacy) === '1';

    state.reportBlocks = normalizeReportBlocks(JSON.parse(localStorage.getItem(LS.reportBlocks) || 'null'));

    const etfDiv = JSON.parse(localStorage.getItem(LS.etfDividends) || 'null');
    if (etfDiv && typeof etfDiv.byCode === 'object') state.etfDiv = etfDiv;
    const fundDiv = JSON.parse(localStorage.getItem(LS.fundDividends) || 'null');
    if (fundDiv && typeof fundDiv.byNavId === 'object') state.fundDiv = fundDiv;

    // 明細頁的篩選：只收認得的值，改版後留下的舊 key 直接丟掉
    const ledger = JSON.parse(localStorage.getItem(LS.ledger) || 'null');
    if (ledger && typeof ledger === 'object') {
      if (LEDGER_RANGES.includes(ledger.range)) state.ledger.range = ledger.range;
      if (typeof ledger.from === 'string') state.ledger.from = ledger.from;
      if (typeof ledger.to === 'string') state.ledger.to = ledger.to;
      if (Array.isArray(ledger.kinds)) {
        state.ledger.kinds = ledger.kinds.filter((k) => LEDGER_KINDS.some((x) => x.key === k));
      }
      if (Array.isArray(ledger.styles)) {
        state.ledger.styles = ledger.styles.filter((s) => s === '小額' || s === '單筆');
      }
      state.ledger.split = !!ledger.split;
    }

    const saved = JSON.parse(localStorage.getItem(LS.fields) || 'null');
    if (Array.isArray(saved)) {
      // 過濾掉已經不存在的欄位名，免得改版後留下垃圾
      state.fields = saved.filter((k) => HOLDING_FIELDS.some((f) => f.key === k));
    }

    for (const entity of ENTITIES) {
      state[entity] = JSON.parse(localStorage.getItem(LS.data + entity) || '[]');
    }
  } catch (err) {
    console.warn('讀取本機資料失敗', err);
  }
}

function saveLocal() {
  try {
    for (const entity of ENTITIES) {
      localStorage.setItem(LS.data + entity, JSON.stringify(state[entity]));
    }
    if (state.lastSync) localStorage.setItem(LS.lastSync, state.lastSync);
  } catch (err) {
    toast('本機儲存空間不足');
  }
}

/* ==========================================================================
   API（Google Apps Script）
   ========================================================================== */

/**
 * 所有讀寫都走 POST，密語放在 body 裡（不放網址，免得出現在伺服器日誌）。
 * Content-Type 用 text/plain 讓瀏覽器當成「簡單請求」，
 * 才不會發出 Apps Script 無法回應的 OPTIONS 預檢。
 */
async function apiCall(payload) {
  const res = await fetch(state.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...payload, secret: state.secret || '' }),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`連線失敗（${res.status}）`);
  const data = await res.json();

  // 後端每個回應都會帶版本，沒帶就是還沒更新的舊版
  state.apiVersion = data.apiVersion || '舊版';
  try { localStorage.setItem(LS.apiVersion, state.apiVersion); } catch (err) { /* 無妨 */ }

  if (!data.ok) {
    const err = new Error(data.error || '伺服器回報錯誤');
    if (data.authError) err.authError = true; // 密語錯誤，讓上層特別提示
    throw err;
  }
  return data;
}

/* ==========================================================================
   同步
   ========================================================================== */

function setSyncStatus(kind, text) {
  const chip = $('sync-chip');
  chip.className = 'sync-chip' + (kind ? ` is-${kind}` : '');
  $('sync-text').textContent = text;
}

function pendingCount() {
  return ENTITIES.reduce((sum, e) => sum + state[e].filter((r) => r._op).length, 0);
}

function refreshSyncChip() {
  const n = pendingCount();
  if (!state.apiUrl) return setSyncStatus('', '尚未設定');
  if (state.syncing) return setSyncStatus('busy', '同步中');
  if (n > 0) return setSyncStatus('wait', `${n} 筆待同步`);
  if (!navigator.onLine) return setSyncStatus('', '離線');
  return setSyncStatus('ok', '已同步');
}

/** 送上試算表的欄位，去掉 _op、_synced 這些只有本機用得到的標記 */
function payloadOf(record) {
  const out = {};
  for (const key of Object.keys(record)) {
    if (key.startsWith('_')) continue;
    out[key] = record[key];
  }
  return out;
}

/**
 * 先把本機佇列推上去，再拉回完整清單。
 * 推送失敗的項目保留 _op 標記，下次同步再試。
 */
async function sync({ silent = true } = {}) {
  if (!state.apiUrl) {
    refreshSyncChip();
    if (!silent) toast('請先到設定填入試算表網址');
    return false;
  }
  if (state.syncing) return false;
  if (!navigator.onLine) {
    refreshSyncChip();
    if (!silent) toast('目前離線，紀錄會先存在手機裡');
    return false;
  }

  state.syncing = true;
  refreshSyncChip();

  let hadError = null;

  try {
    for (const entity of ENTITIES) {
      for (const record of state[entity].filter((r) => r._op)) {
        try {
          if (record._op === 'delete') {
            // 只在伺服器上真的存在過才需要送刪除
            if (record._synced) await apiCall({ action: 'remove', entity, id: record.id });
            state[entity] = state[entity].filter((r) => r.id !== record.id);
          } else {
            await apiCall({ action: 'save', entity, record: payloadOf(record) });
            delete record._op;
            record._synced = true;
          }
        } catch (err) {
          if (/找不到這筆/.test(err.message)) {
            // 伺服器端已經沒有了：要刪的就當作刪成功，要改的改成新增補回去
            if (record._op === 'delete') {
              state[entity] = state[entity].filter((r) => r.id !== record.id);
            } else {
              record._op = 'create';
            }
          } else {
            hadError = err;
          }
        }
      }
    }

    // 拉回伺服器版本，疊上仍未同步的本機變更
    const data = await apiCall({ action: 'list' });
    for (const entity of ENTITIES) {
      state[entity] = mergeById(data[entity] || [], state[entity]);
    }
    state.lastSync = new Date().toISOString();
    saveLocal();
  } catch (err) {
    hadError = err;
  } finally {
    state.syncing = false;
  }

  render();
  refreshSyncChip();
  state.lastError = hadError || null;

  if (hadError) {
    setSyncStatus('error', hadError.authError ? '密語錯誤' : '同步失敗');
    if (!silent) toast(hadError.message || '同步失敗');
    return false;
  }
  return true;
}

/** 伺服器版本為底，本機還沒送出去的變更蓋在上面 */
function mergeById(serverRows, localRows) {
  const map = new Map(serverRows.map((r) => [r.id, { ...r, _synced: true }]));

  for (const local of localRows) {
    if (local._op) {
      map.set(local.id, local);
      continue;
    }
    // 試算表偶爾會把 0056 存成 56，前導零一旦掉了就救不回來。
    // 本機還記得完整代號的話就留著，下次寫入會把正確的推回去。
    const server = map.get(local.id);
    if (server && keptLeadingZero(local.code, server.code)) server.code = local.code;
  }

  return [...map.values()];
}

function keptLeadingZero(localCode, serverCode) {
  const mine = String(localCode || '');
  const theirs = String(serverCode || '');
  if (!mine || !theirs || mine === theirs) return false;
  if (mine.length <= theirs.length) return false;
  if (!/^\d+$/.test(mine) || !/^\d+$/.test(theirs)) return false;
  return Number(mine) === Number(theirs);
}

/* ==========================================================================
   資料存取
   ========================================================================== */

function live(entity) {
  return state[entity].filter((r) => r._op !== 'delete');
}

function instrumentById(id) {
  return state.instruments.find((i) => i.id === id) || null;
}

function instrumentName(id) {
  const inst = instrumentById(id);
  if (!inst) return '（已刪除的標的）';
  return inst.name || inst.code || '未命名';
}

function instrumentsOf(type) {
  return live('instruments')
    .filter((i) => i.type === type)
    .sort((a, b) => {
      // 已出清的沉到最後，其餘照代號、名稱排
      const closed = (x) => (x.status === '已出清' ? 1 : 0);
      if (closed(a) !== closed(b)) return closed(a) - closed(b);
      return String(a.code || a.name).localeCompare(String(b.code || b.name), 'zh-Hant');
    });
}

function typeOfTrade(record) {
  const inst = instrumentById(record.instrumentId);
  return inst ? inst.type : ETF;
}

function priceOf(instrumentId) {
  const row = live('prices').find((p) => p.id === instrumentId);
  return row ? Number(row.price) || 0 : 0;
}

function priceRow(instrumentId) {
  return live('prices').find((p) => p.id === instrumentId) || null;
}

/** 美元計價的基金，淨值是美元，換算台幣市值要乘匯率；台幣計價的一律 1 */
function isUsd(instrument) {
  return !!instrument && instrument.currency === 'USD';
}

function rateOf(instrumentId) {
  const inst = instrumentById(instrumentId);
  if (!isUsd(inst)) return 1;
  const row = priceRow(instrumentId);
  const rate = row ? Number(row.rate) || 0 : 0;
  return rate > 0 ? rate : 0;   // 還沒填匯率就算不出台幣市值
}

/**
 * 基金的單筆與定期定額在銀行是兩筆各自獨立的投資明細，各有各的平均淨值，
 * 所以要當成兩個部位分開算。ETF 不分。
 */
function normalizeStyle(style) {
  return style === '單筆' ? '單筆' : '小額';
}

function positionKey(instrumentId, type, style) {
  return type === FUND ? `${instrumentId}|${normalizeStyle(style)}` : instrumentId;
}

/** 某個日期（含）之前累積的持有量，配息表單用來自動帶入持有單位 */
function unitsHeldAt(instrumentId, date, style) {
  const limit = sortKey(date || todayStr());
  const inst = instrumentById(instrumentId);
  const isFund = inst && inst.type === FUND;

  return live('trades')
    .filter((t) => t.instrumentId === instrumentId && sortKey(t.date) <= limit)
    .filter((t) => !isFund || !style || normalizeStyle(t.style) === normalizeStyle(style))
    .reduce((sum, t) => sum + (t.action === SELL ? -Number(t.quantity) : Number(t.quantity)), 0);
}

/* ==========================================================================
   計算

   加權平均成本：買進累積金額 ÷ 買進累積數量。賣出不改變平均成本。
   手續費另外累加，攤進「含手續費的平均成本」——
   它只用來算損益，不影響對帳單上看到的平均淨值。
   ========================================================================== */

/** 數量小於這個就當成零 —— 基金單位數有小數，浮點運算會留下 0.0000001 這種尾巴 */
const EPS = 1e-6;

/**
 * 把一個部位的交易依時間切成一段一段的「持有回合」。
 * 持股歸零就結束一段，下次買進開新的一段、成本從零重新算 ——
 * 賣光之後買回來的那批，成本本來就跟賣掉的那批無關。
 *
 * 賣出時按當下的平均成本扣掉對應成本，所以部分賣出不會動到平均成本。
 */
function buildRounds(trades) {
  const sorted = trades.slice().sort((a, b) => {
    const cmp = sortKey(a.date).localeCompare(sortKey(b.date));
    return cmp || String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });

  const rounds = [];
  let cur = null;

  const open = (date) => ({
    startDate: date,
    endDate: null,
    qty: 0,
    peakQty: 0,        // 這段期間最多持有過多少，已出清時顯示「曾持有」
    cost: 0,           // 含手續費，算損益用
    costExFee: 0,      // 不含手續費，對得上對帳單的平均成本
    fee: 0,
    realized: 0,
    dividends: 0,
    hasEstimate: false,
    oversold: false,   // 有賣超過持有量，損益不準
    closed: false,
  });

  for (const t of sorted) {
    const qty = Number(t.quantity) || 0;
    if (!cur) cur = open(t.date);

    if (t.action === SELL) {
      const avgCost = cur.qty > EPS ? cur.cost / cur.qty : 0;
      const avgExFee = cur.qty > EPS ? cur.costExFee / cur.qty : 0;
      const sold = Math.min(qty, cur.qty);

      // 賣得比手上還多，多出來的部分沒有成本可以扣，損益會虛高。
      // 通常是漏記了某一筆買進，要講出來而不是默默算下去
      if (qty > cur.qty + EPS) cur.oversold = true;

      // 錢是實收的全額，成本只能扣掉真正賣掉的那部分
      cur.realized += (Number(t.cash) || 0) - sold * avgCost;
      cur.cost -= sold * avgCost;
      cur.costExFee -= sold * avgExFee;
      cur.qty -= sold;

      if (cur.qty <= EPS) {
        cur.qty = 0;
        cur.cost = 0;
        cur.costExFee = 0;
        cur.closed = true;
        cur.endDate = t.date;
        rounds.push(cur);
        cur = null;
      }
    } else {
      cur.qty += qty;
      cur.cost += (Number(t.amount) || 0) + (Number(t.fee) || 0);
      cur.costExFee += Number(t.amount) || 0;
      cur.fee += Number(t.fee) || 0;
      cur.peakQty = Math.max(cur.peakQty, cur.qty);
      if (t.date === PRE) cur.hasEstimate = true;
    }
  }

  if (cur) rounds.push(cur);
  return rounds;
}

/**
 * 配息歸到對應的持有回合。
 * 用除息日判定（那天一定還持有），沒填才退回發放日；
 * 除息後才賣掉、賣掉之後才入帳的配息，會落在最後那一段裡。
 */
function assignDividends(rounds, dividends) {
  for (const d of dividends) {
    const date = d.exDate || d.payDate;
    let target = null;
    for (const round of rounds) {
      if (sortKey(round.startDate) <= sortKey(date)) target = round;
    }
    if (!target) target = rounds[0];
    if (target) target.dividends += Number(d.received) || 0;
  }
}

/**
 * 所有部位。ETF 一檔一個；基金一檔分「單筆」與「定期定額」兩個。
 * 每個部位帶著自己的持有回合，最後一段沒結束就是目前持有中的。
 *
 * 傳 asOf（'YYYY-MM-DD'）就只算到那天為止，用來回推「那個時點手上有多少成本」
 * —— 報表頁的配息率要拿年度末的成本當分母，不然會變成用今天的持股
 * 去除去年的配息，中間賣掉什麼那個百分比就沒意義了。
 *
 * 注意：現價永遠是最新的那一筆，所以 asOf 模式下 value / unrealized
 * 不是「那天的市值」，別拿去算歷史損益。要的是 cost。
 */
function buildPositions(asOf) {
  const map = new Map();
  const limit = asOf ? sortKey(asOf) : null;
  const within = (date) => !limit || sortKey(date) <= limit;

  const ensure = (inst, style) => {
    const key = positionKey(inst.id, inst.type, style);
    if (!map.has(key)) {
      map.set(key, {
        key,
        instrument: inst,
        type: inst.type,
        style: inst.type === FUND ? normalizeStyle(style) : '',
        trades: [],
        dividends: [],
      });
    }
    return map.get(key);
  };

  for (const t of live('trades')) {
    if (!within(t.date)) continue;
    const inst = instrumentById(t.instrumentId);
    if (inst) ensure(inst, t.style).trades.push(t);
  }

  for (const d of live('dividends')) {
    // 配息用除息日歸屬，跟 assignDividends 一致
    if (!within(d.exDate || d.payDate)) continue;
    const inst = instrumentById(d.instrumentId);
    if (!inst) continue;

    // 配息的型態跟交易對不起來時（例如只記了配息還沒記交易），
    // 掛到這檔的第一個部位，至少不會憑空消失
    const key = positionKey(inst.id, inst.type, d.style);
    const position = map.get(key)
      || [...map.values()].find((p) => p.instrument.id === inst.id);
    if (position) position.dividends.push(d);
  }

  const positions = [];
  for (const position of map.values()) {
    const rounds = buildRounds(position.trades);
    assignDividends(rounds, position.dividends);

    const current = rounds.find((r) => !r.closed) || null;
    const closed = rounds.filter((r) => r.closed);
    const price = priceOf(position.instrument.id);
    const rate = rateOf(position.instrument.id);

    // 美元計價又還沒填匯率的話，算不出台幣市值，當成「沒有價格」處理
    const priced = price > 0 && rate > 0;

    const qty = current ? current.qty : 0;
    const costWithFee = current ? current.cost : 0;
    const costExFee = current ? current.costExFee : 0;

    // 成本要不要含手續費由開關決定。之後所有用到 cost 的地方都吃這個基準，
    // 不含費時看到的「價格漲跌」才是純粹的價格變動
    const cost = state.excludeFee ? costExFee : costWithFee;
    const value = priced ? qty * price * rate : 0;

    positions.push({
      ...position,
      rounds,
      current,
      closed,
      qty,
      cost,
      costWithFee,
      costExFee,
      fee: costWithFee - costExFee,
      price,
      rate,
      value,
      hasPrice: priced,
      avgPrice: current && current.qty > EPS ? current.costExFee / current.qty : 0,
      unrealized: priced ? value - cost : null,
      // trades 是陣列，但同名的 dividends 在這裡是「目前回合的配息金額」——
      // 上面展開進來的那個同名陣列會被它蓋掉。要原始紀錄請用 dividendRows
      dividendRows: position.dividends,
      dividends: current ? current.dividends : 0,
      hasEstimate: current ? current.hasEstimate : false,
      oversold: rounds.some((r) => r.oversold),
      // 有持股卻沒有成本（期初只填了數量），損益算出來是假的
      costUnknown: !!current && current.qty > EPS && current.cost <= 0,
      pastRealized: closed.reduce((sum, r) => sum + r.realized, 0),
      allDividends: rounds.reduce((sum, r) => sum + r.dividends, 0),
    });
  }

  return positions;
}

/** 目前還持有的部位 */
function heldPositions() {
  return buildPositions().filter((p) => p.qty > EPS);
}

/** 已出清的每一段，新的在前面 */
function closedRounds() {
  const out = [];
  for (const position of buildPositions()) {
    for (const round of position.closed) {
      out.push({ position, round });
    }
  }
  return out.sort((a, b) => sortKey(b.round.endDate).localeCompare(sortKey(a.round.endDate)));
}

/**
 * 帳戶餘額 ＝ 期初 ＋ 存入 ＋ 交割折讓 − 提領 ＋ 賣出實收 ＋ 配息實領 − 買進實扣
 * 兩個帳戶各算各的：ETF 走券商，基金走基金平台。
 *
 * 只有「提領」是減項，其餘（存入、券商事後退回的交割折讓）都是錢進來。
 *
 * 「2025 之前」的期初持股不扣款 —— 那筆錢在期初餘額被填進來之前
 * 早就付掉了，再扣一次會變成負的。
 */
function balanceOf(type) {
  const account = ACCOUNT_OF[type];
  let balance = 0;

  for (const c of live('cashflows')) {
    if (c.account !== account) continue;
    balance += c.action === '提領' ? -(Number(c.amount) || 0) : (Number(c.amount) || 0);
  }
  for (const t of live('trades')) {
    if (typeOfTrade(t) !== type || t.date === PRE) continue;
    balance += t.action === SELL ? (Number(t.cash) || 0) : -(Number(t.cash) || 0);
  }
  for (const d of live('dividends')) {
    if (typeOfTrade(d) !== type) continue;
    balance += Number(d.received) || 0;
  }
  return balance;
}

/** 某一年的配息，依發放日歸月。期初那些沒有日期的紀錄不會出現在這裡 */
function dividendStats(year) {
  const months = MONTH_LABELS.map(() => ({ [ETF]: 0, [FUND]: 0, total: 0 }));
  let etf = 0, fund = 0;

  for (const d of live('dividends')) {
    if (yearOf(d.payDate) !== year) continue;
    const m = monthOf(d.payDate);
    if (!m) continue;
    const amount = Number(d.received) || 0;
    const type = typeOfTrade(d);
    months[m - 1][type] += amount;
    months[m - 1].total += amount;
    if (type === FUND) fund += amount; else etf += amount;
  }

  return { months, etf, fund, total: etf + fund };
}

/* ---------- 漏記偵測 ---------- */

/** 配息頻率 → 幾個月一次。沒填或「不配息」的不檢查 */
const DIVIDEND_GAP = { 月配: 1, 季配: 3, 半年配: 6, 年配: 12 };

/**
 * 寬限期（天）：間隔的一半，最少 30 天。
 *
 * 開這麼寬是故意的。版本警告那條教訓——警告一旦常出現就會被當成背景雜訊，
 * 真的該注意時反而會漏掉。月配要整整漏掉一期才會講話。
 */
function dividendGrace(gap) {
  return Math.max(30, Math.round(gap * 30.4 / 2));
}

function addMonths(date, n) {
  const [y, m, d] = String(date).split('-').map(Number);
  return new Date(y, m - 1 + n, d);
}

function toYmd(dt) {
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${dt.getFullYear()}-${m}-${d}`;
}

/** 'YYYY-MM-DD' → 年×12＋月，用來算差幾個月 */
function ymNumber(ymd) {
  return Number(String(ymd).slice(0, 4)) * 12 + Number(String(ymd).slice(5, 7));
}

function fmtYm(ymd) {
  return `${String(ymd).slice(0, 4)}/${String(ymd).slice(5, 7)}`;
}

function monthsSince(ymd) {
  return Math.max(0, ymNumber(todayStr()) - ymNumber(ymd));
}

/** 那天這個部位手上還有東西嗎 */
function heldAt(position, ymd) {
  const key = sortKey(ymd);
  return position.rounds.some((round) => {
    const start = sortKey(round.startDate);
    const end = round.closed ? sortKey(round.endDate) : '9999-99-99';
    return key >= start && key <= end;
  });
}

/**
 * 照配息頻率推算，找出「那期該有、卻沒有紀錄」的配息。
 *
 * 這是整本簿子唯一會主動開口的地方。所有數字都建立在「記錄是完整的」上頭，
 * 漏記一筆不會產生任何矛盾，只會安靜地少一塊——沒人守著就永遠不會發現。
 *
 * 三件事跟直覺不一樣，都是拿真實資料跑過才知道的：
 *
 *   1. 用**除息日**推算，不是發放日。除息日是固定的（實際資料裡某檔連續四季
 *      都在 19 號），發放日則浮動：ETF 落後 20～26 天、基金 5～7 天。
 *      用發放日推，間隔會忽長忽短，寬限期就得開更大才不誤報。
 *   2. 基金**照部位分開**檢查。單筆與定期定額是兩筆獨立的投資明細，
 *      同一個除息日各配一次是正常的，混在一起看會被當成重複記帳。
 *   3. 從沒配過的標的要等**兩個間隔**才問。剛買進還沒輪到第一次除息是常態。
 *
 * 某期的預期除息日當天沒持有（還沒買、或早就賣掉了）就不算漏。出清之後的
 * 最後一期因此仍會被問——那筆常常是除息後才賣、賣掉之後錢才入帳的。
 */
function findMissingDividends() {
  const today = todayStr();
  const out = [];

  for (const position of buildPositions()) {
    // ETF 抓過證交所的配息公告的話，公告涵蓋的那一年直接拿公告對，不用猜。
    // 公告沒涵蓋到的更早以前，才退回照頻率推算
    const official = officialDividends(position.instrument);
    const inferred = inferredMisses(position, today);

    if (!official) {
      if (inferred) out.push(inferred);
      continue;
    }

    const misses = official.rows
      .filter((r) => r.perUnit > 0 && r.payDate && addDays(r.payDate, OFFICIAL_GRACE_DAYS) <= today)
      .filter((r) => heldAt(position, dayBefore(r.exDate)))
      .filter((r) => !recordedDividend(position.instrument, r, position.type === FUND ? position.style : ''))
      .sort((a, b) => a.exDate.localeCompare(b.exDate));

    const older = inferred && inferred.kind === 'gap'
      ? inferred.dates.filter((d) => d < official.since)
      : [];

    const count = misses.length + older.length;
    if (!count) continue;
    out.push(older.length
      ? { position, due: older[0], count, kind: 'gap' }
      : { position, due: misses[0].exDate, count, kind: 'official', row: misses[0] });
  }

  // 最舊的排前面——擱最久的最可能已經忘了
  return out.sort((a, b) => sortKey(a.due).localeCompare(sortKey(b.due)));
}

/** 公告上的發放日過了這麼多天還沒記，才開口問 —— 錢剛入帳那幾天還來不及記是常態 */
const OFFICIAL_GRACE_DAYS = 7;

/** 照配息頻率推算的那一套（見上面的說明），給沒有官方公告的標的用 */
function inferredMisses(position, today) {
  const gap = DIVIDEND_GAP[position.instrument.frequency];
  if (!gap) return null;

  const dates = position.dividendRows
    .map((d) => d.exDate || d.payDate)
    .filter(Boolean)
    .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

  if (dates.length) {
    // 推算的月份跟實際除息月份會差一點，容忍半個間隔
    const tolerance = Math.floor(gap / 2);
    const seen = dates.map(ymNumber);
    const misses = [];

    for (let i = 1; i < 200; i += 1) {
      const dueDate = addMonths(dates[0], gap * i);
      const due = toYmd(dueDate);
      if (due > today) break;

      const deadline = new Date(dueDate);
      deadline.setDate(deadline.getDate() + dividendGrace(gap));
      if (toYmd(deadline) > today) continue;                       // 還在寬限期內
      if (!heldAt(position, due)) continue;                        // 那天沒持有
      if (seen.some((m) => Math.abs(m - ymNumber(due)) <= tolerance)) continue;

      misses.push(due);
    }

    return misses.length
      ? { position, due: misses[0], count: misses.length, kind: 'gap', dates: misses }
      : null;
  }

  // 一次都沒領過。已經出清的就算了，那檔的故事已經結束
  if (position.qty <= EPS) return null;

  const firstBuy = position.trades
    .filter((t) => t.action !== SELL && t.date && t.date !== PRE)
    .map((t) => t.date)
    .sort()[0];
  if (!firstBuy) return null;

  return toYmd(addMonths(firstBuy, gap * 2)) <= today
    ? { position, due: firstBuy, count: 0, kind: 'never', dates: [] }
    : null;
}

/** 今年只算到這個月為止，去年以前就是整整 12 個月 */
function monthsElapsed(year) {
  const now = new Date();
  if (year > now.getFullYear()) return 1;
  if (year < now.getFullYear()) return 12;
  return now.getMonth() + 1;
}

/** 那一年的結算日。今年還沒過完，就結算到今天為止 */
function yearEndOf(year) {
  return year >= thisYear() ? todayStr() : `${year}-12-31`;
}

/**
 * 報表頁「分開看」的一欄：ETF 或基金，各自一份。
 *
 * 配息看的是「那一年」，投入成本與損益看的是「現在手上有什麼」——
 * 一個是現金流、一個是部位，本來就是兩個問題。
 *
 * 只有配息率同時吃到兩邊，所以它的分母要退回年度末：
 * 拿去年領的息去除今年的持股，中間賣掉什麼那個百分比就不成立了。
 */
function typeStats(year, type) {
  const divided = dividendStats(year);
  const dividends = type === ETF ? divided.etf : divided.fund;

  const positions = buildPositions().filter((p) => p.type === type);
  const held = positions.filter((p) => p.qty > EPS);

  const cost = held.reduce((s, p) => s + p.cost, 0);
  const value = held.reduce((s, p) => s + (p.hasPrice ? p.value : p.cost), 0);
  const realized = positions.reduce(
    (sum, p) => sum + p.rounds.reduce((a, r) => a + r.realized, 0), 0
  );

  const base = buildPositions(yearEndOf(year))
    .filter((p) => p.type === type && p.qty > EPS)
    .reduce((sum, p) => sum + p.cost, 0);

  return {
    dividends,
    cost,
    value,
    realized,
    unrealized: value - cost,
    fee: held.reduce((sum, p) => sum + p.fee, 0),
    // 那年結束時已經清空（或還沒開始）就算不出比率，顯示破折號而不是 0%
    yieldRate: base > 0 ? dividends / base : null,
    // 基金的兩個部位共用一個淨值，照標的去重才不會多算
    missing: new Set(held.filter((p) => !p.hasPrice).map((p) => p.instrument.id)).size,
  };
}

/** 有紀錄的年份，加上今年，新的在前面 */
function availableYears() {
  const years = new Set([thisYear()]);
  for (const d of live('dividends')) {
    const y = yearOf(d.payDate);
    if (y) years.add(y);
  }
  for (const t of live('trades')) {
    const y = yearOf(t.date);
    if (y) years.add(y);
  }
  return [...years].sort((a, b) => b - a);
}

/* ---------- 明細頁：期間與篩選 ---------- */

const ymOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/** 這個月往前推 n 個月 */
function monthBack(n) {
  const now = new Date();
  return ymOf(new Date(now.getFullYear(), now.getMonth() - n, 1));
}

/** 有紀錄的最早月份。期初沒有月份，不算在內 */
function earliestMonth() {
  let earliest = '';
  const take = (date) => {
    if (!date || date === PRE) return;
    const ym = String(date).slice(0, 7);
    if (ym.length === 7 && (!earliest || ym < earliest)) earliest = ym;
  };
  for (const t of live('trades')) take(t.date);
  for (const d of live('dividends')) take(d.payDate);
  return earliest || ymOf(new Date());
}

/** 明細頁目前框住的期間，'YYYY-MM'，兩端都含 */
function ledgerRange() {
  const now = ymOf(new Date());
  const L = state.ledger;

  if (L.range === 'recent6') return { from: monthBack(5), to: now };
  if (L.range === 'recent12') return { from: monthBack(11), to: now };
  if (L.range === 'year') return { from: `${thisYear()}-01`, to: now };
  if (L.range === 'custom' && L.from && L.to) {
    // 起迄選反了就掉過來，不要回一段永遠是空的期間
    return L.from <= L.to ? { from: L.from, to: L.to } : { from: L.to, to: L.from };
  }
  return { from: earliestMonth(), to: now };
}

/** 期間橫跨幾個月，兩端都算 */
function monthSpan(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return Math.max(1, (ty - fy) * 12 + (tm - fm) + 1);
}

function fmtMonth(ym) {
  return String(ym).replace('-', '/');
}

/** 自訂期間的下拉選項：最早一筆到本月，不給未來的月份 */
function monthList() {
  const out = [];
  const first = earliestMonth();
  const now = ymOf(new Date());
  let d = new Date(Number(first.slice(0, 4)), Number(first.slice(5, 7)) - 1, 1);

  for (let i = 0; i < 600; i += 1) {   // 防呆上限，正常跑不到
    const ym = ymOf(d);
    out.push(ym);
    if (ym >= now) break;
    d = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  }
  return out;
}

/**
 * 交易上記的型態。沒填就是沒填 —— 不要跟「小額」混為一談。
 *
 * normalizeStyle() 把空值當小額，那是為了讓基金的部位有地方可掛；
 * 但在明細頁，把沒記型態的買進算進「定期定額」，數字看起來會很合理卻是錯的。
 */
function styleOf(record) {
  if (record.style === '單筆') return '單筆';
  if (record.style === '小額') return '小額';
  return '';
}

/**
 * 明細頁：期間內、勾選中的紀錄，新的在前。
 *
 * 兩種型態都勾等於不篩，沒記型態的也留著；只勾一種時它們會被排掉，
 * 所以另外數出來，在畫面上講一聲，免得以為那幾筆憑空不見了。
 */
function ledgerEntries() {
  const { from, to } = ledgerRange();
  const { kinds, styles } = state.ledger;
  const wanted = styles.length === 2 ? null : styles;
  const out = [];
  let untagged = 0;

  // 期初沒有月份，規格上也不計入任何月份的統計，所以不進明細
  const inRange = (date) => {
    if (!date || date === PRE) return false;
    const ym = String(date).slice(0, 7);
    return ym >= from && ym <= to;
  };

  for (const t of live('trades')) {
    if (!inRange(t.date)) continue;
    if (!kinds.includes(t.action === SELL ? 'sell' : 'buy')) continue;

    const style = styleOf(t);
    if (wanted && !wanted.includes(style)) {
      if (!style) untagged += 1;
      continue;
    }
    out.push({ kind: 'trade', record: t, date: t.date, type: typeOfTrade(t) });
  }

  if (kinds.includes('dividend')) {
    for (const d of live('dividends')) {
      if (!inRange(d.payDate)) continue;
      out.push({ kind: 'dividend', record: d, date: d.payDate, type: typeOfTrade(d) });
    }
  }

  out.sort((a, b) => {
    const cmp = sortKey(b.date).localeCompare(sortKey(a.date));
    return cmp || String(b.record.createdAt || '').localeCompare(String(a.record.createdAt || ''));
  });

  return { entries: out, untagged };
}

/**
 * 小計。金額用「帳戶實扣／實收」，跟對帳單上扣的數字一樣。
 * 勾了「不含手續費」就退回成交金額 —— 那時候淨額不再等於帳戶的實際變動，畫面上要講。
 */
function ledgerTally(entries) {
  const blank = () => ({ buy: 0, sell: 0, dividend: 0, buyN: 0, sellN: 0, divN: 0, net: 0 });
  const box = { [ETF]: blank(), [FUND]: blank() };

  for (const e of entries) {
    const b = box[e.type] || box[ETF];
    const r = e.record;

    if (e.kind === 'dividend') {
      b.dividend += Number(r.received) || 0;
      b.divN += 1;
      continue;
    }

    const amount = state.excludeFee ? (Number(r.amount) || 0) : (Number(r.cash) || 0);
    if (r.action === SELL) { b.sell += amount; b.sellN += 1; }
    else { b.buy += amount; b.buyN += 1; }
  }

  for (const type of [ETF, FUND]) {
    box[type].net = box[type].dividend + box[type].sell - box[type].buy;
  }
  return box;
}

/* ==========================================================================
   渲染
   ========================================================================== */

function render() {
  const page = state.page;
  $('page-record').hidden = page !== 'record';
  $('page-report').hidden = page !== 'report';
  $('page-holdings').hidden = page !== 'holdings';
  $('page-ledger').hidden = page !== 'ledger';
  $('page-settings').hidden = page !== 'settings';

  // 只有記錄頁有「記一筆」這個動作
  $('btn-fab').hidden = page !== 'record';

  const eye = $('btn-privacy');
  eye.classList.toggle('is-on', state.privacy);
  eye.setAttribute('aria-pressed', state.privacy ? 'true' : 'false');
  eye.setAttribute('aria-label', state.privacy ? '顯示金額' : '遮住金額');


  for (const tab of document.querySelectorAll('.tab')) {
    const active = tab.dataset.page === page;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  $('btn-settings').classList.toggle('is-active', page === 'settings');

  const titles = {
    record: '存錢筒', report: '報表', holdings: '持股', ledger: '明細', settings: '設定',
  };
  $('topbar-title').textContent = titles[page] || '存錢筒';

  if (page === 'record') renderRecord();
  if (page === 'report') renderReport();
  if (page === 'holdings') renderHoldings();
  if (page === 'ledger') renderLedger();
  if (page === 'settings') renderSettings();
}

/* ---------- 記錄頁 ---------- */

function renderRecord() {
  // 限定這一頁——「記一筆」面板裡也有 .picker__btn
  for (const btn of document.querySelectorAll('#page-record .picker__btn')) {
    btn.classList.toggle('is-active', btn.dataset.category === state.category);
  }

  const actions = $('actions');
  actions.hidden = !state.category;
  if (state.category) $('actions-title').textContent = state.category;

  renderMissing();
  renderRecent();
}

/** 首頁最多列這麼多期，再多就只講數量 */
const MISSING_LIMIT = 5;

/** 目前列出來的那幾期，點下去要拿得到公告的整筆資料 */
let missingShown = [];

/** 漏記提醒。沒事的時候整張卡不出現 */
function renderMissing() {
  const items = findMissingDividends();
  const card = $('missing-card');

  card.hidden = items.length === 0;
  if (!items.length) return;

  // 一個部位可能缺好幾期，標題講總期數，列表照部位聚合 —— 兩邊要加得起來
  const total = items.reduce((sum, i) => sum + Math.max(1, i.count), 0);
  $('missing-title').textContent = total === 1
    ? '有一期好像還沒記'
    : `有 ${total} 期好像還沒記`;

  const shown = items.slice(0, MISSING_LIMIT);
  missingShown = shown;
  $('missing-list').innerHTML = shown.map((item, index) => {
    const p = item.position;
    // 基金要連部位一起講 —— 單筆和定期定額是分開發的，只講標的名會不知道補哪一邊
    const name = p.type === FUND
      ? `${instrumentName(p.instrument.id)} · ${styleLabel(p.style, p.type)}`
      : instrumentName(p.instrument.id);

    const freq = p.instrument.frequency || '';
    let meta;
    if (item.kind === 'official') {
      const r = item.row;
      meta = p.type === FUND
        ? `${fmtDate(r.exDate)} 基準 · 約 ${fmtDate(r.payDate)} 發放 · 每單位 ${fmtNum(r.perUnit, 6)}`
        : `${fmtDate(r.exDate)} 除息 · ${fmtDate(r.payDate)} 發放 · 每股 ${fmtNum(r.perUnit, 4)}`
        + (item.count > 1 ? `，共 ${item.count} 期沒記` : ' 沒記');
    } else if (item.kind === 'never') {
      meta = `${freq} · 買了 ${monthsSince(item.due)} 個月，一次都還沒領過`;
    } else if (item.count > 1) {
      meta = `${freq} · ${fmtYm(item.due)} 起有 ${item.count} 期沒記`;
    } else {
      meta = `${freq} · ${fmtYm(item.due)} 那期沒記`;
    }

    return `
      <button class="alert__item" type="button"
              data-missing-index="${index}"
              data-missing-id="${escapeHtml(p.instrument.id)}"
              data-missing-style="${escapeHtml(p.style || '')}"
              data-missing-date="${escapeHtml(item.kind === 'never' ? '' : item.due)}">
        <span class="alert__body">
          <span class="alert__name">${escapeHtml(name)}</span>
          <span class="alert__meta">${escapeHtml(meta)}</span>
        </span>
        <span class="alert__go">去記 ›</span>
      </button>`;
  }).join('');

  // 猜錯了要有出路：記一筆 0 元，那期就補起來了，也不用另外做忽略清單
  const extra = items.length - shown.length;
  const foot = $('missing-foot');
  foot.hidden = false;
  foot.textContent = (extra ? `還有 ${extra} 期沒列出來。` : '')
    + '那一期本來就沒配（或配 0）的話，記一筆 0 元就不會再問。';
}

/** 首頁預設只列這麼多，其餘收在「查看全部」後面 */
const RECENT_LIMIT = 5;

function renderRecent() {
  const list = $('recent-list');
  const entries = recentEntries();
  const showAll = state.showAllRecent;
  const shown = showAll ? entries : entries.slice(0, RECENT_LIMIT);

  $('recent-title').textContent = state.category ? `最近的${state.category}紀錄` : '最近紀錄';

  // 選了類別卻空空如也時也要講一句，不然只剩一片空白，會以為是壞掉
  $('record-empty').hidden = entries.length > 0;
  if (!entries.length) {
    const brandNew = !live('trades').length && !live('dividends').length && !live('cashflows').length;
    $('record-empty-title').textContent = brandNew
      ? '還沒有任何紀錄'
      : `還沒有${state.category || ''}的紀錄`;
    $('record-empty-hint').textContent = state.category
      ? '從上面選買進、賣出或配息開始記'
      : '選 ETF 或基金，記下第一筆';
  }

  list.innerHTML = shown.map(entryHtml).join('');

  const more = $('btn-recent-more');
  more.hidden = entries.length <= RECENT_LIMIT;
  more.classList.toggle('is-open', showAll);
  $('recent-more-text').textContent = showAll ? '收起' : `查看全部 ${entries.length} 筆`;
}

/** 三種紀錄混在一起，照日期新的在前 */
function recentEntries() {
  const cat = state.category;
  const out = [];

  for (const t of live('trades')) {
    if (cat && typeOfTrade(t) !== cat) continue;
    out.push({ kind: 'trade', record: t, date: t.date });
  }
  for (const d of live('dividends')) {
    if (cat && typeOfTrade(d) !== cat) continue;
    out.push({ kind: 'dividend', record: d, date: d.payDate });
  }
  for (const c of live('cashflows')) {
    if (cat && c.account !== ACCOUNT_OF[cat]) continue;
    out.push({ kind: 'cash', record: c, date: c.date });
  }

  return out.sort((a, b) => {
    const cmp = sortKey(b.date).localeCompare(sortKey(a.date));
    if (cmp) return cmp;
    return String(b.record.createdAt || '').localeCompare(String(a.record.createdAt || ''));
  });
}

function entryHtml(entry) {
  const r = entry.record;

  if (entry.kind === 'trade') {
    const inst = instrumentById(r.instrumentId);
    const type = inst ? inst.type : ETF;
    const isBuy = r.action !== SELL;
    const meta = [
      fmtDate(r.date),
      fmtQty(type, r.quantity),
      r.price ? `@ ${fmtNum(r.price, 4)}` : '',
      r.style ? styleLabel(r.style, type) : '',
    ].filter(Boolean).join(' · ');

    // 期初那筆沒有實際扣款，顯示金額只會讓人以為當天真的付了錢
    const amountHtml = r.date === PRE
      ? '<span class="entry__amount entry__amount--none">期初</span>'
      : `<span class="entry__amount ${isBuy ? 'entry__amount--out' : 'entry__amount--in'}">
           ${isBuy ? '−' : '+'}${fmtMoney(r.cash).replace('−', '')}
         </span>`;

    return `
      <button class="entry" type="button" data-entity="trades" data-id="${escapeHtml(r.id)}">
        <span class="entry__tag entry__tag--${isBuy ? 'buy' : 'sell'}">${isBuy ? '買' : '賣'}</span>
        <span class="entry__body">
          <span class="entry__name">${escapeHtml(instrumentName(r.instrumentId))}</span>
          <span class="entry__meta">${escapeHtml(meta)}</span>
        </span>
        ${amountHtml}
      </button>`;
  }

  if (entry.kind === 'dividend') {
    const meta = [fmtDate(r.payDate), r.perUnit ? `每單位 ${fmtNum(r.perUnit, 4)}` : '']
      .filter(Boolean).join(' · ');
    return `
      <button class="entry" type="button" data-entity="dividends" data-id="${escapeHtml(r.id)}">
        <span class="entry__tag entry__tag--div">息</span>
        <span class="entry__body">
          <span class="entry__name">${escapeHtml(instrumentName(r.instrumentId))}</span>
          <span class="entry__meta">${escapeHtml(meta)}</span>
        </span>
        <span class="entry__amount entry__amount--in">+${fmtMoney(r.received).replace('−', '')}</span>
      </button>`;
  }

  const isIn = r.action !== '提領';
  const meta = [fmtDate(r.date), r.account === '券商' ? '券商' : '基金平台', r.note || '']
    .filter(Boolean).join(' · ');
  return `
    <button class="entry" type="button" data-entity="cashflows" data-id="${escapeHtml(r.id)}">
      <span class="entry__tag entry__tag--cash">⇅</span>
      <span class="entry__body">
        <span class="entry__name">${escapeHtml(r.action || (isIn ? '存入' : '提領'))}</span>
        <span class="entry__meta">${escapeHtml(meta)}</span>
      </span>
      <span class="entry__amount ${isIn ? 'entry__amount--in' : 'entry__amount--out'}">
        ${isIn ? '+' : '−'}${fmtMoney(r.amount).replace('−', '')}
      </span>
    </button>`;
}

/* ---------- 報表頁 ---------- */

function renderReport() {
  applyReportBlocks();
  const years = availableYears();
  if (!state.reportYear || !years.includes(state.reportYear)) state.reportYear = years[0];
  const year = state.reportYear;

  $('year-bar').innerHTML = years.map((y) => `
    <button class="yearbar__btn ${y === year ? 'is-active' : ''}" type="button" data-year="${y}">
      ${y} 年
    </button>`).join('');

  const split = state.reportSplit;
  for (const btn of document.querySelectorAll('#report-mode .seg__btn')) {
    btn.classList.toggle('is-active', (btn.dataset.mode === 'split') === split);
  }

  const stats = dividendStats(year);
  const elapsed = monthsElapsed(year);
  const etf = typeStats(year, ETF);
  const fund = typeStats(year, FUND);

  /* ---- 配息 ---- */

  $('rp-div-total').hidden = split;
  $('rp-div-split').hidden = !split;

  $('rp-total').textContent = fmtMoney(stats.total);
  $('rp-avg').textContent = fmtMoney(stats.total / elapsed);
  $('rp-avg-label').textContent = year === thisYear()
    ? `平均每月（÷ ${elapsed} 個月）`
    : '平均每月（÷ 12）';
  $('rp-etf').textContent = fmtMoney(stats.etf);
  $('rp-fund').textContent = fmtMoney(stats.fund);

  if (split) {
    $('rp-div-cmp').innerHTML =
      divColHtml(ETF, etf, elapsed) + divColHtml(FUND, fund, elapsed);
  }

  renderChart(stats, year, split);

  /* ---- 帳戶餘額 ---- */

  $('bal-etf').textContent = fmtMoney(balanceOf(ETF));
  $('bal-fund').textContent = fmtMoney(balanceOf(FUND));

  /* ---- 投入與損益 ---- */

  const cost = etf.cost + fund.cost;
  const value = etf.value + fund.value;
  const realized = etf.realized + fund.realized;
  const allDiv = live('dividends').reduce((s, d) => s + (Number(d.received) || 0), 0);

  $('rp-pl-total').hidden = split;
  $('rp-pl-cmp').hidden = !split;

  $('rp-cost').textContent = fmtMoney(cost);
  $('rp-value').textContent = fmtMoney(value);
  setPL($('rp-unreal'), value - cost);
  setPL($('rp-real'), realized);
  $('rp-alldiv').textContent = fmtMoney(allDiv);

  $('rp-real-split').hidden = Math.round(realized) === 0;
  $('rp-real-etf').textContent = fmtMoney(etf.realized, { sign: true });
  $('rp-real-fund').textContent = fmtMoney(fund.realized, { sign: true });

  if (split) {
    $('rp-pl-cmp').innerHTML = plColHtml(ETF, etf) + plColHtml(FUND, fund);
  }

  $('rp-exclude-fee').checked = state.excludeFee;
  $('pie-exclude-fee').checked = state.excludeFee;

  renderPie(split);
  renderDivCalendar();

  const missing = etf.missing + fund.missing;
  const hint = $('rp-price-hint');
  hint.hidden = missing === 0;
  hint.textContent = missing
    ? `有 ${missing} 檔還沒填現價，市值先用成本計算 —— 到「持股」更新一下比較準。`
    : '';
}

/** 分開看的一欄：配息。平均每月的分母直接印出來，今年 ÷ 已過月數、去年 ÷ 12 */
function divColHtml(type, s, elapsed) {
  const cls = type === ETF ? 'etf' : 'fund';
  const rate = s.yieldRate === null ? '—' : `${(s.yieldRate * 100).toFixed(1)}%`;

  return `
    <div class="cmp__col cmp__col--${cls}">
      <span class="cmp__name">${type}</span>
      <div class="cmp__row cmp__row--lead">
        <span>平均每月</span><strong>${fmtMoney(s.dividends / elapsed)}</strong>
      </div>
      <div class="cmp__row cmp__row--sub">
        <span>分母</span><strong>÷ ${elapsed} 個月</strong>
      </div>
      <div class="cmp__rule"></div>
      <div class="cmp__row"><span>全年累積</span><strong>${fmtMoney(s.dividends)}</strong></div>
      <div class="cmp__row"><span>配息率</span><strong>${rate}</strong></div>
    </div>`;
}

/** 分開看的一欄：投入與損益。這裡全是「現在手上有什麼」，只有年度配息是那一年的 */
function plColHtml(type, s) {
  const cls = type === ETF ? 'etf' : 'fund';
  const tone = (v) => (Math.round(v) > 0 ? 'is-gain' : (Math.round(v) < 0 ? 'is-loss' : ''));

  // 手續費那行的講法跟著開關走：算進成本裡的是「其中」，沒算進去的是「另付」
  const feeLabel = state.excludeFee ? '另付手續費' : '其中手續費';

  return `
    <div class="cmp__col cmp__col--${cls}">
      <span class="cmp__name">${type}</span>
      <div class="cmp__row"><span>投入成本</span><strong>${fmtMoney(s.cost)}</strong></div>
      <div class="cmp__row cmp__row--sub">
        <span>${feeLabel}</span><strong>${fmtMoney(s.fee)}</strong>
      </div>
      <div class="cmp__row"><span>目前市值</span><strong>${fmtMoney(s.value)}</strong></div>
      <div class="cmp__rule"></div>
      <div class="cmp__row">
        <span>未實現</span>
        <strong class="${tone(s.unrealized)}">${fmtMoney(s.unrealized, { sign: true })}</strong>
      </div>
      <div class="cmp__row">
        <span>已實現</span>
        <strong class="${tone(s.realized)}">${fmtMoney(s.realized, { sign: true })}</strong>
      </div>
      <div class="cmp__row"><span>年度配息</span><strong>${fmtMoney(s.dividends)}</strong></div>
    </div>`;
}

function setPL(el, value) {
  const v = Math.round(value);
  el.textContent = fmtMoney(v, { sign: true });
  el.classList.toggle('is-gain', v > 0);
  el.classList.toggle('is-loss', v < 0);
}

/**
 * 合計看堆疊（這個月總共領多少），分開看換雙柱。
 *
 * 換圖形不是為了好看：堆疊圖每根柱都是滿的，看起來像每個月都穩定進帳，
 * 但 ETF 季配、基金月配這件事整個被疊掉了 —— 而那正是要比的東西。
 */
function renderChart(stats, year, split) {
  const currentMonth = year === thisYear() ? new Date().getMonth() + 1 : 0;

  $('chart').hidden = !!split;
  $('chart-split').hidden = !split;

  if (split) renderGroupedChart(stats, currentMonth);
  else renderStackedChart(stats, currentMonth);

  // 圖例要寫出左右 —— 兩色在色盲模擬下幾乎同色，位置才是真正分得出來的線索
  $('chart-legend').innerHTML = `
    <span class="legend__item">
      <i class="legend__swatch legend__swatch--etf"></i>ETF${split ? '（左）' : ''}
    </span>
    <span class="legend__item">
      <i class="legend__swatch legend__swatch--fund"></i>基金${split ? '（右）' : ''}
    </span>`;

  const hint = $('chart-hint');
  hint.hidden = !split;
  hint.textContent = split ? '兩根一組，比的是各自每個月領多少，不是加起來。' : '';
}

/** 分開看：一個月兩根，只標最高的那一根 —— 24 根都標會擠成一團 */
function renderGroupedChart(stats, currentMonth) {
  const max = Math.max(...stats.months.map((m) => Math.max(m[ETF], m[FUND])), 1);
  const peakMonth = stats.months.findIndex((m) => Math.max(m[ETF], m[FUND]) === max);

  $('chart-split').innerHTML = stats.months.map((m, i) => {
    const bar = (value, cls) => (value > 0
      ? `<div class="gcol__bar gcol__bar--${cls}" style="height:${Math.max(3, (value / max) * 100)}%"></div>`
      : `<div class="gcol__bar gcol__bar--${cls} gcol__bar--zero"></div>`);

    return `
      <div class="gcol ${i + 1 === currentMonth ? 'is-current' : ''}">
        <span class="gcol__peak">${i === peakMonth ? fmtShort(max) : ''}</span>
        <div class="gcol__plot">${bar(m[ETF], 'etf')}${bar(m[FUND], 'fund')}</div>
        <span class="gcol__label">${MONTH_LABELS[i]}</span>
      </div>`;
  }).join('');
}

function renderStackedChart(stats, currentMonth) {
  const max = Math.max(...stats.months.map((m) => m.total), 1);

  $('chart').innerHTML = stats.months.map((m, i) => {
    const height = m.total ? Math.max(4, (m.total / max) * 100) : 0;
    const etfPart = m.total ? (m[ETF] / m.total) * 100 : 0;
    const fundPart = m.total ? (m[FUND] / m.total) * 100 : 0;

    return `
      <div class="chart__col ${i + 1 === currentMonth ? 'is-current' : ''}">
        <span class="chart__value">${fmtShort(m.total)}</span>
        <div class="chart__bar" style="height:${height}%">
          <div class="chart__seg chart__seg--etf" style="height:${etfPart}%"></div>
          <div class="chart__seg chart__seg--fund" style="height:${fundPart}%"></div>
        </div>
        <span class="chart__label">${MONTH_LABELS[i]}</span>
      </div>`;
  }).join('');
}

/* ---------- 報表頁：投入佔比 ---------- */

/** 佔不到這個比例的併成「其他」，不然十幾檔的細條擠在一起，塊上也標不下字 */
const PIE_FOLD = 0.05;
const PIE_KEEP = 5;

/** 目前持有的，一檔一筆。基金的單筆和定期定額合成一塊 —— 要看的是「這一檔」佔多少 */
function costByInstrument() {
  const map = new Map();
  for (const p of heldPositions()) {
    const id = p.instrument.id;
    const row = map.get(id) || { id, name: p.instrument.name, type: p.type, cost: 0 };
    row.cost += p.cost;
    map.set(id, row);
  }
  return [...map.values()].filter((r) => r.cost > 0);
}

/**
 * ETF 排前、基金排後，各自由大到小。顏色是各自那一類的深淺：
 * t = 0 是最大的那塊（a 端），越小越往 b 端。同色系是為了跟主題的 ETF／基金色一致，
 * 合計時也一眼看得出兩邊各佔多少。
 */
function pieSlices(items) {
  const total = items.reduce((s, r) => s + r.cost, 0);
  const sorted = items.slice().sort((a, b) => (a.type === b.type
    ? b.cost - a.cost
    : (a.type === ETF ? -1 : 1)));

  // 最大的幾檔一定自己一塊：檔數一多、每檔都不到 5% 時，才不會整個圓只剩一塊「其他」。
  // 只有一檔太小的話也照畫，併成「其他 1 檔」反而多繞一圈
  const top = new Set(items.slice().sort((a, b) => b.cost - a.cost).slice(0, PIE_KEEP));
  const small = sorted.filter((r) => !top.has(r) && r.cost / total < PIE_FOLD);
  const folded = small.length > 1 ? small : [];
  const shown = sorted.filter((r) => !folded.includes(r));

  for (const type of [ETF, FUND]) {
    const group = shown.filter((r) => r.type === type);
    const key = type === ETF ? 'etf' : 'fund';
    group.forEach((r, i) => {
      const t = group.length > 1 ? i / (group.length - 1) : 0;
      r.fill = `color-mix(in srgb, var(--pie-${key}-a) ${Math.round((1 - t) * 100)}%, var(--pie-${key}-b))`;
      r.ink = t < 0.5 ? 'var(--pie-a-ink)' : 'var(--pie-b-ink)';
    });
  }

  const slices = shown.slice();
  if (folded.length) {
    slices.push({
      other: true,
      name: `其他 ${folded.length} 檔`,
      cost: folded.reduce((s, r) => s + r.cost, 0),
      fill: 'var(--pie-other)',
      ink: 'var(--pie-other-ink)',
    });
  }
  return { total, slices, folded };
}

function fmtShare(value, total, digits = 1) {
  return `${(value / total * 100).toFixed(digits)}%`;
}

/** 目前畫在畫面上的圓，給浮出說明查資料用。分開看時有兩個，用 data-pie 分 */
let pieShown = [];

/** 從 12 點鐘方向順時針畫。夠大的塊上直接標百分比，小的看下面清單或點一下 */
function pieSvg(pie, p) {
  const { total, slices } = pie;
  const R = 110;
  const at = (angle, r) => `${(R + r * Math.cos(angle)).toFixed(2)},${(R + r * Math.sin(angle)).toFixed(2)}`;
  // 每一塊都要能被滑鼠指到、被點到、被鍵盤選到，說明的內容由 showPieTip 補
  const attrs = (s, i) => `data-pie="${p}" data-slice="${i}" tabindex="0" fill="${s.fill}"
    aria-label="${escapeHtml(s.name)} ${fmtShare(s.cost, total)}"`;

  if (slices.length === 1) {
    const s = slices[0];
    s.mid = -Math.PI / 2;
    s.tipR = 0;
    return `<svg class="pie" viewBox="0 0 220 220" role="group" aria-label="投入佔比">
      <circle cx="${R}" cy="${R}" r="${R}" ${attrs(s, 0)}></circle>
      <text x="${R}" y="${R}" text-anchor="middle" dominant-baseline="central" fill="${s.ink}" data-slice="0">100%</text>
    </svg>`;
  }

  let angle = -Math.PI / 2;
  let body = '';
  slices.forEach((s, i) => {
    const sweep = (s.cost / total) * Math.PI * 2;
    const end = angle + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    s.mid = angle + sweep / 2;
    s.tipR = R * 0.64;
    body += `<path d="M${R},${R} L${at(angle, R)} A${R},${R} 0 ${large} 1 ${at(end, R)} Z" ${attrs(s, i)}></path>`;
    if (s.cost / total >= 0.06) {
      const [x, y] = at(s.mid, s.tipR).split(',');
      body += `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" fill="${s.ink}" data-slice="${i}">${fmtShare(s.cost, total, 0)}</text>`;
    }
    angle = end;
  });
  return `<svg class="pie" viewBox="0 0 220 220" role="group" aria-label="投入佔比">${body}</svg>`;
}

function pieListHtml({ total, slices, folded }, p) {
  const row = (s, i) => `
    <div class="pie-row" data-pie="${p}" data-slice="${i}">
      <i style="background:${s.fill}"></i>
      <span>${escapeHtml(s.name)}</span>
      <strong>${fmtMoney(s.cost)}</strong>
      <em>${fmtShare(s.cost, total)}</em>
    </div>`;
  const sub = (r) => `
    <div class="pie-row pie-row--sub" data-pie="${p}" data-sub>
      <span>${escapeHtml(r.name)}</span>
      <strong>${fmtMoney(r.cost)}</strong>
      <em>${fmtShare(r.cost, total)}</em>
    </div>`;
  return `<div class="pie-list">${slices.map(row).join('')}${folded.map(sub).join('')}</div>`;
}

/**
 * 指到（或點到）某一塊：浮出名稱、金額、%，其他塊變淡，清單裡那一列亮起來。
 * 小塊上面沒標字，這是唯一能直接從圖上知道「這塊是誰」的方式。
 */
function showPieTip(p, i) {
  hidePieTip();
  const pie = pieShown[p];
  const s = pie && pie.slices[i];
  if (!s) return;

  const box = $('rp-pie');
  const svg = box.querySelector(`.pie[data-index="${p}"]`);
  svg.classList.add('has-hot');
  for (const el of box.querySelectorAll(`[data-pie="${p}"][data-slice="${i}"], .pie[data-index="${p}"] text[data-slice="${i}"]`)) {
    el.classList.add('is-hot');
  }
  if (s.other) {
    for (const el of box.querySelectorAll(`.pie-row--sub[data-pie="${p}"]`)) el.classList.add('is-hot');
  }

  const names = s.other
    ? `<span class="pie-tip__sub">${pie.folded.map((r) => escapeHtml(r.name)).join('、')}</span>`
    : '';
  const tip = document.createElement('div');
  tip.className = 'pie-tip';
  tip.id = 'pie-tip';
  tip.innerHTML = `
    <span class="pie-tip__name"><i style="background:${s.fill}"></i>${escapeHtml(s.name)}</span>
    <strong>${fmtMoney(s.cost)}</strong><span class="pie-tip__pct">${fmtShare(s.cost, pie.total)}</span>
    ${names}`;
  box.appendChild(tip);

  // 錨在那一塊的外緣：上半圈的框往上長、下半圈的往下長，才不會蓋住被指到的那塊。
  // 只有一整塊（100%）時沒有方向，放在圓的上方
  const r = svg.getBoundingClientRect();
  const scale = r.width / 220;
  const reach = pie.slices.length === 1 ? 110 : 116;
  const ax = r.left + (110 + reach * Math.cos(s.mid)) * scale;
  const ay = r.top + (110 + reach * Math.sin(s.mid)) * scale;
  const below = pie.slices.length > 1 && Math.sin(s.mid) > 0.2;
  tip.classList.toggle('pie-tip--below', below);

  const b = box.getBoundingClientRect();
  const half = tip.offsetWidth / 2;
  const x = Math.min(Math.max(ax - b.left, half), b.width - half);
  tip.style.left = `${x}px`;
  tip.style.top = `${ay - b.top + (below ? 4 : -4)}px`;
}

function hidePieTip() {
  const box = $('rp-pie');
  $('pie-tip')?.remove();
  for (const el of box.querySelectorAll('.is-hot, .has-hot')) el.classList.remove('is-hot', 'has-hot');
}

/**
 * 合計：一個圓，上面多一行 ETF／基金 各佔多少。
 * 分開看：兩個圓，各自算到 100%，標題旁邊再寫這一類佔全部多少。
 */
function renderPie(split) {
  const items = costByInstrument();
  $('rp-pie-card').hidden = items.length === 0;
  if (!items.length) return;

  const total = items.reduce((s, r) => s + r.cost, 0);
  pieShown = [];
  const draw = (pie) => {
    const p = pieShown.push(pie) - 1;
    return pieSvg(pie, p).replace('<svg class="pie"', `<svg class="pie" data-index="${p}"`) + pieListHtml(pie, p);
  };
  const costOf = (type) => items.filter((r) => r.type === type).reduce((s, r) => s + r.cost, 0);

  if (!split) {
    const both = costOf(ETF) > 0 && costOf(FUND) > 0;
    const pie = pieSlices(items);
    $('rp-pie').innerHTML = `
      <div class="kv"><span>總投入成本</span><strong>${fmtMoney(total)}</strong></div>
      ${both ? `<div class="pie-mix">
        <span><i class="legend__swatch legend__swatch--etf"></i>ETF ${fmtShare(costOf(ETF), total)}</span>
        <span><i class="legend__swatch legend__swatch--fund"></i>基金 ${fmtShare(costOf(FUND), total)}</span>
      </div>` : ''}
      ${draw(pie)}`;
    return;
  }

  $('rp-pie').innerHTML = [ETF, FUND].map((type) => {
    const group = items.filter((r) => r.type === type);
    if (!group.length) return '';
    const pie = pieSlices(group);
    const cls = type === ETF ? 'etf' : 'fund';
    return `
      <div class="pie-sec">
        <div class="pie-sec__head pie-sec__head--${cls}">
          <span>${type}</span>
          <small>${fmtMoney(pie.total)} · 佔全部 ${fmtShare(pie.total, total)}</small>
        </div>
        ${draw(pie)}
      </div>`;
  }).join('');
}

/* ---------- 持股頁 ---------- */

function renderHoldings() {
  const positions = buildPositions();
  const held = positions.filter((p) => p.qty > EPS);

  const value = held.reduce((s, p) => s + (p.hasPrice ? p.value : p.cost), 0);
  const cost = held.reduce((s, p) => s + p.cost, 0);
  const dividends = held.reduce((s, p) => s + p.dividends, 0);

  // 跟每張卡片的主數字用同一種算法（含配息），
  // 不然上面寫「未實現」、下面寫「含息」，同一頁兩套標準會看不懂
  $('hd-value').textContent = fmtMoney(value);
  $('hd-cost').textContent = fmtMoney(cost);
  $('hd-div').textContent = fmtMoney(dividends);
  setPL($('hd-pl'), value - cost + dividends);
  // 總計的賺賠跟卡片裡的同一個開關，不然收合列不講、總計卻大字寫著
  $('hd-pl-row').hidden = !state.fields.includes('pl') && !state.fields.includes('plpct');

  // 手續費總額寫在開關旁邊，才知道這個勾影響多少錢
  const fee = held.reduce((s, p) => s + p.fee, 0);
  $('exclude-fee').checked = state.excludeFee;
  $('fee-hint').textContent = fee > 0
    ? `${state.excludeFee ? '已扣掉' : '含'} ${fmtMoney(fee)}`
    : '';

  const closed = closedRounds();
  $('holdings-empty').hidden = held.length > 0 || closed.length > 0;
  $('holdings-totals').hidden = held.length === 0;

  /* 標的在試算表被刪掉、交易卻還在的話，那些錢照樣扣了帳戶餘額，
     持股卻找不到它們 —— 帳目對不起來又查無原因，所以要講出來 */
  const orphans = live('trades').filter((t) => !instrumentById(t.instrumentId));
  const orphanNote = $('orphan-note');
  orphanNote.hidden = orphans.length === 0;
  if (orphans.length) {
    const amount = orphans.reduce((s, t) => s + Math.abs(Number(t.cash) || 0), 0);
    orphanNote.textContent =
      `有 ${orphans.length} 筆交易找不到對應的標的（金額共 ${fmtMoney(amount)}）。`
      + '它們仍然算進帳戶餘額，但不會出現在持股裡。'
      + '多半是標的在試算表被刪掉了 —— 把標的加回來，或把那幾筆紀錄刪掉。';
  }

  // 有 ETF、或有填了淨值代碼的基金，才顯示「更新現價」。
  // 顯示設定那顆按鈕只要有持股就在
  const etfs = held.filter((p) => p.type === ETF);
  $('hold-tools').hidden = held.length === 0;
  $('btn-refresh-prices').hidden = etfs.length === 0 && navFunds().length === 0;

  const stamps = etfs
    .map((p) => priceRow(p.instrument.id))
    .filter((row) => row && row.updatedAt)
    .map((row) => row.updatedAt)
    .sort();
  $('quote-hint').textContent = stamps.length
    ? `上次更新 ${fmtStamp(stamps[stamps.length - 1])}`
    : (etfs.length ? '從證交所抓，盤後是當日收盤' : '基金淨值來自鉅亨網');

  // 同一檔基金的單筆與定期定額要並在同一張卡片裡，所以先照標的收攏
  const cards = [];
  const byInstrument = new Map();
  for (const position of held) {
    const id = position.instrument.id;
    if (!byInstrument.has(id)) {
      const card = { instrument: position.instrument, type: position.type, lots: [] };
      byInstrument.set(id, card);
      cards.push(card);
    }
    byInstrument.get(id).lots.push(position);
  }

  const groups = [
    { type: ETF, rows: cards.filter((c) => c.type === ETF) },
    { type: FUND, rows: cards.filter((c) => c.type === FUND) },
  ].filter((g) => g.rows.length);

  // 佔比的分母用上面那個總市值，每張卡片才加得起來剛好 100%
  $('holdings-list').innerHTML = groups.map((g) => `
    <p class="hold-group__title">${g.type}</p>
    ${g.rows.map((card) => holdingHtml(card, value)).join('')}
  `).join('');

  renderClosed(closed);
}

/** 損益數字 ＋ 報酬率，成本為零時不顯示百分比 */
function plHtml(amount, base, { cls = 'hold__pl' } = {}) {
  if (amount === null || amount === undefined) return `<span class="${cls} is-flat">—</span>`;
  const v = Math.round(amount);
  const tone = v > 0 ? 'is-gain' : (v < 0 ? 'is-loss' : 'is-flat');
  const pct = base ? (amount / base) * 100 : 0;
  const pctHtml = base
    ? `<small class="pl__pct">${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%</small>`
    : '';
  return `<span class="${cls} ${tone}">${fmtMoney(v, { sign: true })}${pctHtml}</span>`;
}

/**
 * 一檔一列，點了才展開細節。
 *
 * 收合時只有「名字 ＋ 賺賠多少」，一個畫面掃得完；
 * 展開後把損益拆成「價格漲跌 ＋ 配息」，
 * 不然像高配息基金常見的「價格在跌、配息補回來還有賺」的狀況，
 * 兩個顏色相反的數字並排會看不懂到底是賺是賠。
 */
function holdingHtml(card, totalValue = 0) {
  const inst = card.instrument;
  const isETF = card.type === ETF;
  const priceLabel = isETF ? '現價' : '淨值';
  const lots = card.lots;

  const qty = lots.reduce((s, p) => s + p.qty, 0);
  const cost = lots.reduce((s, p) => s + p.cost, 0);
  const dividends = lots.reduce((s, p) => s + p.dividends, 0);
  const past = lots.reduce((s, p) => s + p.pastRealized, 0);
  const value = lots.reduce((s, p) => s + p.value, 0);
  const hasPrice = lots[0].hasPrice;
  const price = lots[0].price;
  const rate = lots[0].rate;
  const usd = isUsd(inst);
  const hasEstimate = lots.some((p) => p.hasEstimate);

  const row = priceRow(inst.id);
  const updated = row && row.updatedAt ? fmtDate(String(row.updatedAt).slice(0, 10)) : '';

  const split = lots.length > 1;   // 同一檔基金既有單筆也有定期定額
  const singleStyle = !split && card.type === FUND ? styleLabel(lots[0].style, card.type) : '';
  const open = state.expanded.has(inst.id);

  const unrealized = value - cost;
  const total = unrealized + dividends;      // 含息，對得上對帳單的「參考損益」

  const tags = [
    singleStyle ? `<span class="hold__tag">${singleStyle}</span>` : '',
    usd ? '<span class="hold__tag hold__tag--usd">USD</span>' : '',
  ].join('');

  /* ---------- 收合時看到的那一列 ----------

     主數字是「這支投了多少」。這本簿子是拿來查「我有什麼」的，不是「我賺了嗎」——
     賺賠和報酬率都在「顯示哪些資訊」裡，預設關著。

     順帶一提，App 的報酬率本來就會比券商高，因為它把配息算進去了
     （券商的 ETF 庫存只算價差）。那是為了對得上基金對帳單的「參考損益」，
     同一個畫面沒辦法同時對上兩種對帳單。 */

  // 沒有成本就沒有「投入多少」可言，硬算出來的數字只會騙人
  const costUnknown = lots.some((p) => p.costUnknown);

  const headline = costUnknown
    ? '<span class="hold__amount is-flat">—</span><span class="hold__pct is-flat">缺成本</span>'
    : `<span class="hold__amount">${fmtMoney(cost)}</span>
       <span class="hold__pct is-flat">投入</span>`;

  // 配息 0 的時候不佔位子——沒領過就是沒領過，寫「配息 $0」只是雜訊
  const summary = [
    fmtQty(card.type, qty),
    dividends > 0 ? `配息 ${fmtMoney(dividends)}` : '',
  ].filter(Boolean).join(' · ');

  /* ---------- 展開後 ---------- */

  const line = (label, value, extra = '') =>
    `<div class="split-row ${extra}"><span>${label}</span><span>${value}</span></div>`;

  const detail = [];

  const on = (key) => state.fields.includes(key);

  if (costUnknown) {
    detail.push(line('持有', fmtQty(card.type, qty)));
    if (hasPrice) detail.push(line('現值', `<b>${fmtMoney(value)}</b>`));
    detail.push(line('領到的配息', `<b>${fmtMoney(dividends)}</b>`));
    detail.push(`<p class="hold__note">這個部位沒有成本資料（期初只填了數量），
      算不出投入多少。到「所有紀錄」把期初那筆的金額補上就會出現。</p>`);
  } else if (hasPrice) {
    detail.push(line('現值', `<b>${fmtMoney(value)}</b>`));

    // 賺賠預設不出現。要看的人自己去「顯示哪些資訊」勾，
    // 金額和百分比分開勾——百分比跟券商的算法不一樣，不是每個人都想看
    if (on('pl') || on('plpct')) {
      const amount = on('pl') ? fmtMoney(total, { sign: true }) : '';
      const pct = on('plpct') ? `<small>${fmtPct(total, cost)}</small>` : '';
      detail.push(line('含息報酬',
        `<b class="${toneOf(total)}">${amount} ${pct}</b>`, 'split-row--total'));
    }
  } else {
    detail.push(line('領到的配息', `<b>${fmtMoney(dividends)}</b>`));
    detail.push(`<p class="hold__note">還沒填${priceLabel}，算不出現值</p>`);
  }

  // 單價資訊放小字：知道成本和現價各是多少，但不搶主數字的版面
  const facts = [];
  if (on('avg') && !split) {
    facts.push(`${usd ? '每單位成本' : '平均成本'} ${fmtNum(lots[0].avgPrice, usd ? 2 : 4)}`);
  }
  if (on('price')) facts.push(`${priceLabel} ${price > 0 ? fmtNum(price, 4) : '未填'}`);
  if (on('rate') && usd) facts.push(`匯率 ${rate > 0 ? fmtNum(rate, 4) : '未填'}`);
  if (on('share') && totalValue > 0) {
    // 沒填現價的那幾檔，總計是拿成本當市值的，這裡要用同一套規則才加得起來
    const mine = lots.reduce((sum, p) => sum + (p.hasPrice ? p.value : p.cost), 0);
    facts.push(`佔比 ${(mine / totalValue * 100).toFixed(1)}%`);
  }
  if (facts.length) detail.push(`<p class="hold__facts">${escapeHtml(facts.join(' · '))}</p>`);

  if (split) detail.push(`<div class="lots">${lots.map((p) => lotHtml(p, hasPrice)).join('')}</div>`);

  const notes = [];
  if (hasEstimate) notes.push('含 2025 之前概估期初，成本僅供參考');
  if (lots.some((p) => p.oversold)) {
    notes.push('有一筆賣出超過當時的持有量，多賣的部分沒有成本可扣，損益偏高 —— 可能漏記了買進');
  }
  if (Math.round(past) !== 0) notes.push(`過去已實現 ${fmtMoney(past, { sign: true })}`);
  if (notes.length) detail.push(`<p class="hold__note">${escapeHtml(notes.join(' · '))}</p>`);

  return `
    <div class="hold ${isETF ? 'hold--etf' : 'hold--fund'} ${open ? 'is-open' : ''}">
      <button class="hold__row" type="button" data-toggle-id="${escapeHtml(inst.id)}"
              aria-expanded="${open ? 'true' : 'false'}">
        <svg class="hold__caret" viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true">
          <path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="hold__main">
          <span class="hold__name">${escapeHtml(inst.name || '未命名')}${
            inst.code ? `<span class="hold__code">${escapeHtml(inst.code)}</span>` : ''
          }${tags}</span>
          <span class="hold__sub">${escapeHtml(summary)}</span>
        </span>
        <span class="hold__figures">${headline}</span>
      </button>

      <div class="hold__detail" ${open ? '' : 'hidden'}>
        ${detail.join('')}
        <div class="hold__foot">
          <button class="linkbtn" type="button" data-detail-id="${escapeHtml(inst.id)}">
            所有紀錄 ›
          </button>
          <button class="hold__price-btn ${hasPrice ? '' : 'is-missing'}" type="button"
                  data-price-id="${escapeHtml(inst.id)}">
            ${hasPrice ? `更新${priceLabel}${updated ? ` · ${updated}` : ''}` : `填${priceLabel}`}
          </button>
        </div>
      </div>
    </div>`;
}

function toneOf(amount) {
  const v = Math.round(amount);
  return v > 0 ? 'is-gain' : (v < 0 ? 'is-loss' : 'is-flat');
}

function fmtPct(amount, base) {
  if (!base) return '';
  const pct = (amount / base) * 100;
  return `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%`;
}

function styleLabel(style, type) {
  if (style === '單筆') return type === ETF ? '自己下單' : '單筆';
  return '定期定額';
}

function lotHtml(position, hasPrice) {
  const usd = isUsd(position.instrument);
  // 分段的賺賠也跟著「顯示哪些資訊」走，不然收合列不講、分段卻自己講
  const showPL = state.fields.includes('pl') || state.fields.includes('plpct');
  const unrealized = hasPrice && showPL ? position.value - position.cost : null;

  // 投入成本另起一行，第一行才不會擠。
  // 這裡不放報酬率，卡片上方已經有整檔的了
  const sub = [
    `投入 ${fmtMoney(position.cost)}`,
    `平均 ${fmtNum(position.avgPrice, usd ? 2 : 4)}`,
    hasPrice ? `市值 ${fmtMoney(position.value)}` : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="lot">
      <span class="lot__name">${styleLabel(position.style, position.type)}</span>
      <span class="lot__qty">${fmtQty(position.type, position.qty)}</span>
      <span class="lot__avg"></span>
      ${showPL ? plHtml(unrealized, 0, { cls: 'lot__pl' }) : '<span class="lot__pl"></span>'}
      <span class="lot__sub">${sub}</span>
    </div>`;
}

/** 已出清：預設收起來，上面那排數字才不會被歷史洗掉 */
function renderClosed(rounds) {
  const section = $('closed-section');
  section.hidden = rounds.length === 0;
  if (!rounds.length) return;

  const total = rounds.reduce((sum, r) => sum + r.round.realized, 0);
  $('closed-title').textContent =
    `已出清 ${rounds.length} 筆 · 已實現 ${fmtMoney(total, { sign: true })}`;

  $('btn-closed-toggle').setAttribute('aria-expanded', state.showClosed ? 'true' : 'false');
  $('btn-closed-toggle').classList.toggle('is-open', state.showClosed);
  $('closed-list').hidden = !state.showClosed;

  $('closed-list').innerHTML = rounds.map(({ position, round }) => {
    const inst = position.instrument;
    const tag = position.type === FUND ? `<span class="hold__tag">${styleLabel(position.style, position.type)}</span>` : '';
    const period = `${fmtDate(round.startDate)} – ${fmtDate(round.endDate)}`;
    const meta = [
      period,
      `曾持有 ${fmtQty(position.type, round.peakQty)}`,
      round.dividends ? `期間配息 ${fmtMoney(round.dividends)}` : '',
      // 超賣的那一段賣完就進這裡，警告要跟著過來
      round.oversold ? '賣出超過持有量，損益偏高' : '',
    ].filter(Boolean).join(' · ');

    return `
      <div class="closed__item">
        <div class="closed__head">
          <span class="closed__name hold__name--link" data-detail-id="${escapeHtml(inst.id)}"
                role="button" tabindex="0">${escapeHtml(inst.name || '未命名')}${
            inst.code ? `<span class="hold__code">${escapeHtml(inst.code)}</span>` : ''
          }${tag}</span>
          ${plHtml(round.realized, 0, { cls: 'closed__pl' })}
        </div>
        <div class="closed__meta">${escapeHtml(meta)}</div>
      </div>`;
  }).join('');
}

/* ---------- 明細頁 ---------- */

function saveLedger() {
  try { localStorage.setItem(LS.ledger, JSON.stringify(state.ledger)); } catch (err) { /* 無妨 */ }
}

function renderLedger() {
  const L = state.ledger;
  const { from, to } = ledgerRange();
  const span = monthSpan(from, to);

  for (const btn of document.querySelectorAll('#ledger-range .yearbar__btn')) {
    btn.classList.toggle('is-active', btn.dataset.range === L.range);
  }
  for (const chip of document.querySelectorAll('#ledger-kinds .chip')) {
    chip.classList.toggle('is-active', L.kinds.includes(chip.dataset.kind));
  }
  for (const chip of document.querySelectorAll('#ledger-styles .chip')) {
    chip.classList.toggle('is-active', L.styles.includes(chip.dataset.style));
  }
  for (const btn of document.querySelectorAll('#ledger-mode .seg__btn')) {
    btn.classList.toggle('is-active', (btn.dataset.mode === 'split') === L.split);
  }

  $('ledger-range-text').innerHTML =
    `${fmtMonth(from)} <small>～</small> ${fmtMonth(to)} <small>共 ${span} 個月</small>`;

  $('ledger-custom').hidden = L.range !== 'custom';
  if (L.range === 'custom') fillMonthSelects(from, to);

  // 型態只作用在買賣上。只看配息時整排變灰，留在原地才知道它還在、只是這時不管用
  const tradeOn = L.kinds.includes('buy') || L.kinds.includes('sell');
  $('ledger-style-row').classList.toggle('is-off', !tradeOn);

  const { entries, untagged } = ledgerEntries();

  let note = '';
  if (!tradeOn) note = '配息一律全收，不分型態 —— ETF 的配息本來就不分，集保帳戶只有一個。';
  else if (!L.styles.length) note = '型態一個都沒勾，買進和賣出都不會出現。';
  else if (untagged) note = `另有 ${untagged} 筆沒記型態，這個篩選下不會出現。`;
  $('ledger-filter-hint').hidden = !note;
  $('ledger-filter-hint').textContent = note;

  const hasAny = entries.length > 0;
  $('ledger-tally-card').hidden = !hasAny;
  $('ledger-list-card').hidden = !hasAny;
  $('ledger-empty').hidden = hasAny;

  if (!hasAny) {
    $('ledger-empty-hint').textContent = L.kinds.length
      ? '換個期間，或多勾幾種看看'
      : '上面「看什麼」至少要勾一種';
    return;
  }

  renderLedgerTally(ledgerTally(entries), span);

  const shown = entries.slice(0, LEDGER_LIMIT);
  $('ledger-list').innerHTML = shown.map(entryHtml).join('');
  $('ledger-more').hidden = entries.length <= LEDGER_LIMIT;
  $('ledger-more').textContent = entries.length > LEDGER_LIMIT
    ? `共 ${entries.length} 筆，先列出最近 ${LEDGER_LIMIT} 筆。`
    : '';

  // 不含手續費時，這裡的淨額就對不上帳戶餘額了，差的正好是手續費
  const fee = $('ledger-fee-hint');
  fee.hidden = !state.excludeFee;
  fee.textContent = state.excludeFee
    ? '金額不含手續費（跟持股頁同一個開關），所以淨額會跟帳戶實際的變動差一點。'
    : '';
}

/** 0 不加正負號 —— 「−$0」看起來像壞掉 */
function signedMoney(value, isOut) {
  const n = Math.round(Number(value) || 0);
  if (!n) return '$0';
  return (isOut ? '−' : '+') + fmtMoney(Math.abs(n));
}

function renderLedgerTally(box, span) {
  const L = state.ledger;
  const etf = box[ETF];
  const fund = box[FUND];

  // 沒勾的種類不要留一行 $0 佔位子
  const rows = [];
  if (L.kinds.includes('buy')) rows.push({ label: '買進', key: 'buy', count: 'buyN', out: true });
  if (L.kinds.includes('sell')) rows.push({ label: '賣出', key: 'sell', count: 'sellN' });
  if (L.kinds.includes('dividend')) rows.push({ label: '配息', key: 'dividend', count: 'divN' });

  if (L.split) {
    const cell = (value) => `
      <span class="tally-cmp__v ${Math.round(value) > 0 ? 'is-in' : ''}">
        ${fmtMoney(value, { sign: true })}
      </span>`;

    const line = (r) => `
      <div class="tally-cmp">
        <span class="tally-cmp__lbl">${r.label}</span>
        <span class="tally-cmp__v ${r.out ? '' : 'is-in'}">${signedMoney(etf[r.key], r.out)}</span>
        <span class="tally-cmp__v ${r.out ? '' : 'is-in'}">${signedMoney(fund[r.key], r.out)}</span>
      </div>`;

    $('ledger-tally').innerHTML = `
      <div class="tally-head">
        <span class="tally-head__lbl">這段期間</span>
        <span class="tally-head__etf">ETF</span>
        <span class="tally-head__fund">基金</span>
      </div>
      ${rows.map(line).join('')}
      <div class="tally-cmp tally-cmp--sum">
        <span class="tally-cmp__lbl">淨額</span>
        ${cell(etf.net)}
        ${cell(fund.net)}
      </div>`;
    return;
  }

  const all = {};
  for (const key of ['buy', 'sell', 'dividend', 'buyN', 'sellN', 'divN', 'net']) {
    all[key] = etf[key] + fund[key];
  }

  const line = (r) => `
    <div class="tally__row">
      <span>${r.label}<small>${all[r.count]} 筆</small></span>
      <strong class="${r.out ? '' : 'is-in'}">${signedMoney(all[r.key], r.out)}</strong>
    </div>`;

  $('ledger-tally').innerHTML = `
    ${rows.map(line).join('')}
    <div class="tally__row tally__row--sum">
      <span>${all.net >= 0 ? '淨流入' : '淨流出'}<small>平均每月 ${fmtMoney(all.net / span, { sign: true })}</small></span>
      <strong class="${all.net > 0 ? 'is-in' : ''}">${fmtMoney(all.net, { sign: true })}</strong>
    </div>`;
}

function fillMonthSelects(from, to) {
  const months = monthList();
  const options = (selected) => months
    .map((m) => `<option value="${m}"${m === selected ? ' selected' : ''}>${fmtMonth(m)}</option>`)
    .join('');

  $('ledger-from').innerHTML = options(from);
  $('ledger-to').innerHTML = options(to);
}

/* ---------- 設定頁 ---------- */

function renderSettings() {
  $('api-url').value = state.apiUrl;
  $('api-secret').value = state.secret;

  for (const chip of document.querySelectorAll('#theme-chips .chip')) {
    chip.classList.toggle('is-active', chip.dataset.themePref === state.theme);
  }

  $('stat-instruments').textContent = live('instruments').length;
  $('stat-trades').textContent = live('trades').length;
  $('stat-dividends').textContent = live('dividends').length;
  $('stat-cashflows').textContent = live('cashflows').length;
  $('stat-pending').textContent = pendingCount();
  $('stat-lastsync').textContent = state.lastSync
    ? new Date(state.lastSync).toLocaleString('zh-TW', { hour12: false }).replace(/:\d\d$/, '')
    : '—';

  // 後端太舊會冒出一堆看起來莫名其妙的症狀（欄位存不進去、代號的 0 被吃掉），
  // 所以在這裡把版本攤開來，但只有真的過舊才叫人去重新部署
  const api = state.apiVersion;
  const stale = api && versionNumber(api) < versionNumber(REQUIRED_API_VERSION);
  $('version-text').innerHTML = api
    ? `存錢筒 ${APP_VERSION} · 後端 ${escapeHtml(api)}${
        stale ? '<br><span class="version__warn">後端版本太舊，請重新部署 Code.gs</span>' : ''
      }`
    : `存錢筒 ${APP_VERSION} · 資料存於你的 Google 試算表`;

  const list = live('instruments');
  $('instrument-list').innerHTML = list.length
    ? list.map((i) => `
        <button class="chip-list__item chip-list__item--${i.type === ETF ? 'etf' : 'fund'}
                ${i.status === '已出清' ? 'is-closed' : ''}"
                type="button" data-instrument-id="${escapeHtml(i.id)}">
          ${escapeHtml(i.code ? `${i.code} ${i.name}` : i.name)}
        </button>`).join('')
    : '<p class="chip-list__empty">還沒有標的</p>';
}

/* ==========================================================================
   標的明細：某一檔的所有買賣與配息
   ========================================================================== */

function openDetailSheet(instrumentId, { restoreScroll = false } = {}) {
  if (!instrumentById(instrumentId)) return;
  state.editing = null;   // 這是檢視用的面板，沒有在編輯任何一筆
  state.detailId = instrumentId;
  if (!restoreScroll) {
    state.detailFilter = 'all';
    state.detailScroll = 0;
  }

  renderDetail();
  openSheet('detail-sheet');

  // 從編輯面板回來時停回原本捲到的位置 —— 列表可能有幾十筆，
  // 每次都彈回最上面等於要重找一次
  const body = $('detail-sheet').querySelector('.sheet__body');
  requestAnimationFrame(() => { body.scrollTop = restoreScroll ? state.detailScroll : 0; });
}

/**
 * 快速記一筆。兩個入口共用：
 *
 *   右下角的加號   —— 什麼都還不知道，先選類別再選動作
 *   標的明細的「＋」—— 類別與標的都已經知道了，只要選動作；
 *                     入金出金跟個別標的無關，那時候不給
 */
function openQuickSheet(instrumentId = null) {
  const inst = instrumentId ? instrumentById(instrumentId) : null;
  state.quick = { instrumentId: inst ? inst.id : null, category: inst ? inst.type : null };

  $('quick-sheet-title').textContent = inst
    ? (inst.name || inst.code || '這一檔')
    : '要記錄什麼？';

  $('quick-picker').hidden = !!inst;
  $('quick-actions').hidden = !inst;
  $('quick-action-cash').hidden = !!inst;
  $('quick-actions-title').textContent = inst ? `${inst.type} · 記一筆` : '';

  for (const btn of document.querySelectorAll('#quick-picker .picker__btn')) {
    btn.classList.remove('is-active');
  }

  openSheet('quick-sheet');
}

/** 離開明細去編輯之前，記住是哪一檔、捲到哪，等一下要回來 */
function rememberDetailPosition() {
  state.returnToDetail = state.detailId;
  state.detailScroll = $('detail-sheet').querySelector('.sheet__body').scrollTop;
}

function detailEntries() {
  const id = state.detailId;
  const filter = state.detailFilter;
  const out = [];

  if (filter !== 'dividend') {
    for (const t of live('trades')) {
      if (t.instrumentId === id) out.push({ kind: 'trade', record: t, date: t.date });
    }
  }
  if (filter !== 'trade') {
    for (const d of live('dividends')) {
      if (d.instrumentId === id) out.push({ kind: 'dividend', record: d, date: d.payDate });
    }
  }

  return out.sort((a, b) => {
    const cmp = sortKey(b.date).localeCompare(sortKey(a.date));
    return cmp || String(b.record.createdAt || '').localeCompare(String(a.record.createdAt || ''));
  });
}

function renderDetail() {
  const inst = instrumentById(state.detailId);
  if (!inst) return;

  $('detail-sheet-title').textContent = inst.code ? `${inst.code} ${inst.name}` : (inst.name || '標的');

  const positions = buildPositions().filter((p) => p.instrument.id === inst.id);
  const qty = positions.reduce((s, p) => s + p.qty, 0);
  const cost = positions.reduce((s, p) => s + p.cost, 0);
  const value = positions.reduce((s, p) => s + p.value, 0);
  const dividends = positions.reduce((s, p) => s + p.allDividends, 0);
  const realized = positions.reduce(
    (s, p) => s + p.rounds.reduce((a, r) => a + r.realized, 0), 0
  );
  const hasPrice = positions.some((p) => p.hasPrice);

  const row = (label, value, wide) =>
    `<div class="detail-stats__row ${wide ? 'detail-stats__row--wide' : ''}">
       <span>${label}</span><strong>${value}</strong></div>`;

  const plRow = (label, amount, base) => {
    const v = Math.round(amount);
    const tone = v > 0 ? 'is-gain' : (v < 0 ? 'is-loss' : '');
    const pct = base ? ` <small>${v >= 0 ? '+' : '−'}${Math.abs((amount / base) * 100).toFixed(1)}%</small>` : '';
    return `<div class="detail-stats__row detail-stats__row--wide">
              <span>${label}</span><strong class="${tone}">${fmtMoney(v, { sign: true })}${pct}</strong></div>`;
  };

  const stats = [];
  if (qty > EPS) {
    stats.push(row('持有', fmtQty(inst.type, qty)));
    stats.push(row('投入成本', fmtMoney(cost)));
    if (hasPrice) stats.push(row('市值', fmtMoney(value)));
    stats.push(row('累計配息', fmtMoney(dividends)));
    if (hasPrice) stats.push(plRow('含息報酬', value - cost + dividends, cost));
  } else {
    stats.push(row('目前持有', '已出清'));
    stats.push(row('累計配息', fmtMoney(dividends)));
  }
  if (Math.round(realized) !== 0) stats.push(plRow('已實現損益', realized, 0));

  // 買了幾次、其中定期定額幾次。舊資料可能沒存型態，那類另外列，
  // 不要硬歸到某一邊 —— 歸錯了數字看起來還是合理的，最難發現
  const buys = live('trades').filter((t) => t.instrumentId === inst.id && t.action === BUY);
  if (buys.length) {
    const regular = buys.filter((t) => t.style === '小額').length;
    const lump = buys.filter((t) => t.style === '單筆').length;
    const untagged = buys.length - regular - lump;

    const parts = [];
    if (regular) parts.push(`定期定額 ${regular} 次`);
    if (lump) parts.push(`${inst.type === ETF ? '自己下單' : '單筆'} ${lump} 次`);
    if (untagged) parts.push(`未標型態 ${untagged} 次`);

    stats.push(row(`買進 ${buys.length} 次`, parts.join(' · '), true));
  }

  $('detail-stats').innerHTML = stats.join('');

  for (const chip of document.querySelectorAll('#detail-filter .chip')) {
    chip.classList.toggle('is-active', chip.dataset.detail === state.detailFilter);
  }

  const entries = detailEntries();
  $('detail-list').innerHTML = entries.map(entryHtml).join('');
  $('detail-empty').hidden = entries.length > 0;
}

/* ==========================================================================
   顯示哪些資訊
   ========================================================================== */

function openFieldsSheet() {
  renderFieldToggles();
  openSheet('fields-sheet');
}

function renderFieldToggles() {
  $('field-toggles').innerHTML = HOLDING_FIELDS.map((f) => `
    <label class="toggle field-toggle">
      <input type="checkbox" data-field="${f.key}" ${state.fields.includes(f.key) ? 'checked' : ''}>
      <span class="toggle__box" aria-hidden="true"></span>
      <span>${f.label}</span>
      ${f.hint ? `<span class="field-toggle__hint">${f.hint}</span>` : ''}
    </label>`).join('');
}

function saveFields() {
  try {
    localStorage.setItem(LS.fields, JSON.stringify(state.fields));
  } catch (err) {
    // 存不進去就只是這次有效，不影響顯示
  }
  renderHoldings();
}

/* ==========================================================================
   底部面板

   一次只開一個。開啟時鎖住背景捲動，關閉時把暫存清乾淨。
   ========================================================================== */

let openSheetId = null;

/**
 * 換面板時內部會先關掉舊的，那不是使用者按下的「關閉」，
 * 所以不該觸發「回到上一層」。
 */
let switchingSheet = false;

function openSheet(id) {
  switchingSheet = true;
  closeSheet(true);
  switchingSheet = false;

  openSheetId = id;
  const sheet = $(id);
  const scrim = $('scrim');

  sheet.hidden = false;
  scrim.hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => {
    sheet.classList.add('is-open');
    scrim.classList.add('is-open');
  });
}

function closeSheet(immediate = false) {
  if (!openSheetId) return;
  const sheet = $(openSheetId);
  const scrim = $('scrim');
  const id = openSheetId;
  openSheetId = null;

  sheet.classList.remove('is-open');
  scrim.classList.remove('is-open');
  document.body.style.overflow = '';

  const hide = () => {
    if (openSheetId !== id) { sheet.hidden = true; }
    if (!openSheetId) scrim.hidden = true;
  };
  if (immediate) { sheet.hidden = true; scrim.hidden = true; } else { setTimeout(hide, 240); }

  // 這裡不能清 state.editing。openSheet 會先呼叫這裡把上一個面板關掉，
  // 從「標的明細」點某筆進去編輯時，正在編輯的 id 會被清成 null，
  // 存檔就變成新增一筆。各個 open*Sheet 自己都會設好 editing，交給它們。

  // 從明細點進來的，關掉之後回明細，不要整個掉回持股頁
  if (!switchingSheet && state.returnToDetail) {
    const back = state.returnToDetail;
    state.returnToDetail = null;
    openDetailSheet(back, { restoreScroll: true });
  }

  // 從匯入清單點進來的，存完（或取消）回清單，那一筆會變成「已經記過」
  if (!switchingSheet && state.returnToImport && id !== 'import-sheet') {
    state.returnToImport = false;
    openImportSheet();
  }
}

/* ---------- 往下拉關掉 ----------

   頂端那條橫槓，手機上直覺就是往下一撥把它收起來。

   只在「內容已經捲到最上面」或「從握把、標題列起手」時才接管手勢，
   不然使用者想往下看表單後半段，反而會把面板拉掉。
*/

const SHEET_CLOSE_PX = 110;   // 拉超過這個距離放手就關
const SHEET_FLING = 0.55;     // 或者甩得夠快（px/ms），距離不夠也關

function resetSheetDrag(sheet) {
  sheet.style.transition = '';
  sheet.style.transform = '';
  $('scrim').style.opacity = '';
}

function bindSheetDrag(sheet) {
  const body = sheet.querySelector('.sheet__body');

  let startY = 0;
  let dy = 0;
  let vy = 0;            // 最後一段的速度
  let lastY = 0;
  let lastT = 0;
  let dragging = false;
  let settled = false;   // 這次觸控算拖面板還是捲內容，判定過就不再改

  const inside = (t, sel) => t instanceof Element && !!t.closest(sel);

  sheet.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    lastY = startY;
    lastT = e.timeStamp;
    dy = 0;
    vy = 0;
    dragging = false;
    // 從輸入框起手不接管，不然選字會被吃掉
    // 從排序的拖曳把手起手也不接管，不然往下拖一列會把整個面板拉掉
    settled = inside(e.target, 'input, textarea, select, [data-drag-handle]');
  }, { passive: true });

  sheet.addEventListener('touchmove', (e) => {
    if (settled && !dragging) return;
    const y = e.touches[0].clientY;
    const delta = y - startY;

    if (!dragging) {
      if (Math.abs(delta) < 6) return;   // 還看不出要往哪
      settled = true;
      const atTop = !body || body.scrollTop <= 0;
      const canDrag = delta > 0 && (inside(e.target, '.sheet__grip, .sheet__head') || atTop);
      if (!canDrag) return;              // 是要捲內容，讓瀏覽器自己處理
      dragging = true;
      sheet.style.transition = 'none';
    }

    // 只看最後一段的速度。用整段平均的話，「先慢慢拉一點、再往下一甩」
    // 會被前面的慢動作稀釋，甩了也關不掉
    const dt = e.timeStamp - lastT;
    if (dt >= 8) {                       // 取樣太密就先攢著，不然雜訊蓋過訊號
      vy = (y - lastY) / dt;
      lastY = y;
      lastT = e.timeStamp;
    }

    dy = Math.max(0, delta);
    e.preventDefault();                  // 攔下捲動，位置改由我們跟手
    sheet.style.transform = `translateY(${dy}px)`;
    $('scrim').style.opacity = String(Math.max(0, 1 - dy / (sheet.offsetHeight || 1)));
  }, { passive: false });

  const release = (e) => {
    if (!dragging) return;
    dragging = false;

    // 拉到一半停住再放手就不算甩，那時只看拉了多遠
    const flung = e.timeStamp - lastT < 120 && vy > SHEET_FLING;
    const shouldClose = dy > SHEET_CLOSE_PX || flung;

    // 先把 inline 樣式清掉，關閉動畫才接得上目前的位置繼續往下滑
    resetSheetDrag(sheet);
    if (shouldClose) closeSheet();
  };

  sheet.addEventListener('touchend', release);
  sheet.addEventListener('touchcancel', release);
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message;
  el.hidden = !message;
}

/** 選項按鈕（chips）：同一組內只有一個是選中的 */
function setChips(containerId, attr, value) {
  for (const chip of document.querySelectorAll(`#${containerId} .chip`)) {
    chip.classList.toggle('is-active', chip.dataset[attr] === value);
  }
}

function chipValue(containerId, attr) {
  const active = document.querySelector(`#${containerId} .chip.is-active`);
  return active ? active.dataset[attr] : '';
}

/** 填入下拉的標的清單，順便處理「＋ 新增標的」那一項 */
function fillInstrumentSelect(selectId, type, selectedId) {
  const select = $(selectId);
  const list = instrumentsOf(type);

  select.innerHTML = [
    '<option value="">請選擇…</option>',
    ...list.map((i) => `
      <option value="${escapeHtml(i.id)}" ${i.id === selectedId ? 'selected' : ''}>
        ${escapeHtml(i.code ? `${i.code} ${i.name}` : i.name)}${i.status === '已出清' ? '（已出清）' : ''}
      </option>`),
    '<option value="__new">＋ 新增標的…</option>',
  ].join('');

  if (selectedId) select.value = selectedId;
}

/* ==========================================================================
   買進 / 賣出表單
   ========================================================================== */

function openTradeSheet({ category, action, record = null, prefill = null }) {
  state.draft = {
    category,
    action,
    unit: category === ETF ? '股' : '',
    style: category === FUND ? '小額' : '單筆',
  };
  state.editing = record ? { entity: 'trades', id: record.id } : null;

  const isBuy = action === BUY;
  $('trade-sheet-title').textContent = `${category} · ${isBuy ? '買進' : '賣出'}`;
  $('btn-trade-delete').hidden = !record;
  showError('trade-error', '');

  // 從某一檔的明細點「＋ 記一筆」進來的話，標的先選好
  fillInstrumentSelect('t-instrument', category,
    (record && record.instrumentId) || (prefill && prefill.instrumentId) || '');

  // 欄位標籤與順序照各自的單據來排：
  //   ETF        券商的想法：數量 → 價格 → 金額
  //   台幣計價   銀行對帳單：金額 → 淨值 → 單位數
  //   美元計價   贖回／申購通知：單位數 → 淨值 → 匯率 → 台幣金額
  const isETF = category === ETF;
  const usd = isUsd(record ? instrumentById(record.instrumentId) : null)
    || (!record && isUsd(instrumentById($('t-instrument').value)));
  state.draft.usd = usd;

  layoutTradeFields(isETF, usd, isBuy);

  $('t-unit-chips').hidden = !isETF;

  // ETF 也有定期定額（券商的定額投資），只是用詞跟基金平台不一樣
  $('t-style-field').hidden = false;
  $('t-style-regular').textContent = isETF ? '定期定額' : '小額（定期定額）';
  $('t-style-lump').textContent = isETF ? '自己下單' : '單筆';

  if (record) {
    // 編輯既有紀錄：數量若剛好是整張就用「張」顯示，比較好核對
    const useLot = isETF && record.quantity >= 1000 && record.quantity % 1000 === 0;
    state.draft.unit = useLot ? '張' : '股';
    state.draft.style = record.style || (category === FUND ? '小額' : '單筆');

    $('t-qty').value = useLot ? fmtNum(record.quantity / 1000, 3) : fmtNum(record.quantity, 4);
    $('t-price').value = record.price ? fmtNum(record.price, 6) : '';
    $('t-rate').value = record.rate && record.rate !== 1 ? fmtNum(record.rate, 4) : '';
    $('t-amount').value = record.amount ? fmtNum(record.amount, 2) : '';
    $('t-fee').value = record.fee ? fmtNum(record.fee, 2) : '';
    $('t-cash').value = record.cash ? fmtNum(record.cash, 2) : '';
    $('t-note').value = record.note || '';
    $('t-date').value = record.date === PRE ? '' : record.date;
    $('t-initial').checked = record.date === PRE;
    // 編輯時不要再自動覆寫使用者當初存的數字
    for (const id of ['t-qty', 't-amount', 't-cash']) $(id).dataset.auto = '0';
  } else {
    for (const id of ['t-qty', 't-price', 't-rate', 't-amount', 't-fee', 't-cash', 't-note']) $(id).value = '';
    $('t-date').value = todayStr();
    $('t-initial').checked = false;
    for (const id of ['t-qty', 't-amount', 't-cash']) $(id).dataset.auto = '1';
  }

  // 從對帳單匯入：整張照單據填好。自動推算要關掉 ——
  // 這些就是對帳單上的數字，不該被「金額 ÷ 淨值」之類的算式改掉（會差在四捨五入）
  if (!record && prefill && prefill.fromImport) {
    if (prefill.style) state.draft.style = prefill.style;
    $('t-date').value = prefill.date;
    $('t-qty').value = fmtNum(prefill.qty, 4);
    $('t-price').value = prefill.price ? fmtNum(prefill.price, 6) : '';
    $('t-rate').value = prefill.rate && prefill.rate !== 1 ? fmtNum(prefill.rate, 4) : '';
    $('t-amount').value = prefill.amount ? fmtNum(prefill.amount, 2) : '';
    $('t-fee').value = prefill.fee ? fmtNum(prefill.fee, 2) : '';
    $('t-cash').value = prefill.cash ? fmtNum(prefill.cash, 2) : '';
    $('t-note').value = prefill.note || '';
    for (const id of ['t-qty', 't-amount', 't-cash']) $(id).dataset.auto = '0';
  }

  setChips('t-unit-chips', 'unit', state.draft.unit);
  setChips('t-style-chips', 'style', state.draft.style);
  syncTradeInitial();
  updateTradeHints();
  renderAmountQuick();

  openSheet('trade-sheet');
}

/**
 * 申購金額的快捷按鈕：從過去記過的金額挑幾個出來。
 * 定期定額每期都是同一個數字，點一下比重打快。
 *
 * 同一檔標的用過的排前面 —— 不同基金的每期金額往往不一樣。
 */
function recentAmounts(category, action, instrumentId, style, limit = 4) {
  const trades = live('trades')
    .filter((t) => typeOfTrade(t) === category && t.action === action && Number(t.amount) > 0)
    // 只看同一種型態：單筆通常是幾萬，定期定額是幾千，混在一起選項就沒用了
    .filter((t) => category !== FUND || normalizeStyle(t.style) === normalizeStyle(style))
    .sort((a, b) => {
      const cmp = sortKey(b.date).localeCompare(sortKey(a.date));
      return cmp || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

  const preferred = instrumentId ? trades.filter((t) => t.instrumentId === instrumentId) : [];

  const out = [];
  for (const t of [...preferred, ...trades]) {
    const amount = Number(t.amount);
    if (!out.includes(amount)) out.push(amount);
    if (out.length >= limit) break;
  }
  return out;
}

function renderAmountQuick() {
  const box = $('t-amount-quick');
  // 只有台幣計價的基金申購用得上：ETF 的成交金額跟著股價跑；
  // 美元計價的台幣金額是匯率換算出來的，每次都不一樣
  const useful = state.draft.category === FUND
    && state.draft.action === BUY
    && !state.draft.usd;

  const amounts = useful
    ? recentAmounts(FUND, BUY, $('t-instrument').value, chipValue('t-style-chips', 'style'))
    : [];

  box.hidden = amounts.length === 0;
  box.innerHTML = amounts
    .map((a) => `<button class="quick__btn" type="button" data-amount="${a}">${fmtNum(a, 2)}</button>`)
    .join('');
}

/** 期初持股不影響帳戶餘額，「帳戶實扣」那欄就沒有意義，收起來 */
function syncTradeInitial() {
  const on = $('t-initial').checked;
  syncInitialToggle('t-initial', 't-date', 't-initial-hint');
  $('t-cash').closest('.field').hidden = on;

  // 2025 之前的舊部位一律整筆算，不拆定期定額的每一期
  if (on && state.draft.category === FUND) {
    state.draft.style = '單筆';
    setChips('t-style-chips', 'style', '單筆');
    renderAmountQuick();
  }
}

/** 欄位順序與標籤。美元計價的基金多一格匯率，金額欄變成換匯後的台幣 */
function layoutTradeFields(isETF, usd, isBuy) {
  $('t-qty-field').style.order = isETF ? '1' : (usd ? '1' : '3');
  $('t-price-field').style.order = '2';
  $('t-rate-field').style.order = '3';
  $('t-amount-field').style.order = isETF ? '3' : '4';
  $('t-rate-field').hidden = !usd;

  $('t-qty-label').textContent = isETF ? '數量' : '單位數';
  $('t-price-label').textContent = isETF
    ? (isBuy ? '成交價' : '賣出價')
    : (usd ? (isBuy ? '申購淨值（美元）' : '贖回淨值（美元）') : '淨值');
  $('t-rate-label').textContent = isBuy ? '申購匯率' : '結匯匯率';
  $('t-amount-label').textContent = isETF
    ? '成交金額'
    : (usd ? '台幣金額' : (isBuy ? '申購金額' : '贖回金額'));

  $('t-cash-label').textContent = isBuy ? '帳戶實扣' : '帳戶實收';
  $('t-cash-hint').textContent = isBuy
    ? '自動帶入「金額＋手續費」，改成銀行實際扣款最準'
    : (usd
      ? '自動帶入「台幣金額−手續費」，對帳單上的「入帳淨額」最準'
      : '自動帶入「金額−手續費」，改成實際入帳金額最準');

  $('t-amount-hint').textContent = isETF
    ? ''
    : (usd ? '原幣金額 × 匯率，成本與損益都用這個台幣數字算' : '對帳單上的申購金額');
  $('t-fee-hint').textContent = usd
    ? '填台幣金額。算進成本，不影響部位價值'
    : '算進成本，不影響部位價值';
}

/** 勾了「2025 之前」就用不到日期欄了 */
function syncInitialToggle(toggleId, dateId, hintId) {
  const on = $(toggleId).checked;
  $(dateId).disabled = on;
  $(dateId).style.opacity = on ? '.45' : '';
  if (hintId) $(hintId).hidden = !on;
}

/**
 * 三個數字欄位互相推算。只動「還沒被手動改過」的欄位（dataset.auto === '1'），
 * 使用者一旦自己輸入，那欄就不再被蓋掉。
 */
/** 銀行是先把原幣金額四捨五入到分，再乘匯率，跟著做才對得上對帳單的尾數 */
function round2(n) {
  return Math.round(n * 100) / 100;
}

function recalcTrade(changed) {
  const isETF = state.draft.category === ETF;
  const usd = !!state.draft.usd;
  const isBuy = state.draft.action === BUY;

  if (changed) $(changed).dataset.auto = '0';

  const unitScale = state.draft.unit === '張' ? 1000 : 1;
  const qtyInput = parseNum($('t-qty').value);
  const qty = qtyInput * unitScale;
  const price = parseNum($('t-price').value);
  const rate = parseNum($('t-rate').value);
  const amount = parseNum($('t-amount').value);
  const fee = parseNum($('t-fee').value);

  let nextAmount = amount;

  if (isETF) {
    // 數量 × 價格 → 金額
    if ($('t-amount').dataset.auto === '1' && qty && price) {
      nextAmount = Math.round(qty * price);
      $('t-amount').value = fmtNum(nextAmount, 2);
    }
  } else if (usd) {
    // 單位數 × 淨值 × 匯率 → 台幣金額。
    // 中間不要先把原幣四捨五入（那樣 0.495×200.58×31.575 會變 3,135.08 而不是對帳單的 3,135），
    // 而且台幣入帳沒有小數，直接取整到元
    if ($('t-amount').dataset.auto === '1' && qty && price && rate) {
      nextAmount = Math.round(qty * price * rate);
      $('t-amount').value = fmtNum(nextAmount, 2);
    }
  } else {
    // 金額 ÷ 淨值 → 單位數
    if ($('t-qty').dataset.auto === '1' && amount && price) {
      $('t-qty').value = fmtNum(amount / price, 4);
    }
  }

  if ($('t-cash').dataset.auto === '1' && nextAmount) {
    const cash = isBuy ? nextAmount + fee : nextAmount - fee;
    $('t-cash').value = fmtNum(round2(cash), 2);
  }

  updateTradeHints();
}

function updateTradeHints() {
  const isETF = state.draft.category === ETF;
  const hint = $('t-qty-hint');

  // 美元計價：把原幣金額算給使用者看，對帳單上就有這個數字，可以直接核對
  const fxHint = $('t-fx-hint');
  if (state.draft.usd) {
    const qty = parseNum($('t-qty').value);
    const price = parseNum($('t-price').value);
    fxHint.textContent = qty && price
      ? `${fmtNum(qty, 4)} × ${fmtNum(price, 4)} ＝ 原幣金額 USD ${fmtNum(round2(qty * price), 2)}`
      : '';
    fxHint.classList.toggle('is-calc', !!(qty && price));
  } else {
    fxHint.textContent = '';
    fxHint.classList.remove('is-calc');
  }

  if (!isETF) { hint.textContent = ''; hint.classList.remove('is-calc'); return; }

  const unitScale = state.draft.unit === '張' ? 1000 : 1;
  const qty = parseNum($('t-qty').value) * unitScale;
  if (!qty) { hint.textContent = ''; hint.classList.remove('is-calc'); return; }

  hint.textContent = state.draft.unit === '張'
    ? `＝ ${fmtNum(qty, 0)} 股`
    : (qty % 1000 === 0 ? `＝ ${fmtNum(qty / 1000, 2)} 張` : `不足整張（1 張 ＝ 1000 股）`);
  hint.classList.add('is-calc');
}

function submitTrade() {
  const instrumentId = $('t-instrument').value;
  if (!instrumentId || instrumentId === '__new') return showError('trade-error', '請選擇標的');

  const isInitial = $('t-initial').checked;
  const date = isInitial ? PRE : $('t-date').value;
  if (!date) return showError('trade-error', '請選日期');

  const unitScale = state.draft.unit === '張' ? 1000 : 1;
  const quantity = parseNum($('t-qty').value) * unitScale;
  if (!quantity) return showError('trade-error', state.draft.category === ETF ? '請填數量' : '請填單位數');

  const amount = parseNum($('t-amount').value);
  const price = parseNum($('t-price').value);
  const fee = parseNum($('t-fee').value);
  const cashInput = $('t-cash').value.trim();
  const isBuy = state.draft.action === BUY;
  // 期初那筆的錢早就付掉了，記 0 才不會被算進帳戶餘額
  const cash = isInitial ? 0
    : (cashInput ? parseNum(cashInput) : (isBuy ? amount + fee : amount - fee));

  const inst = instrumentById(instrumentId);
  const rate = isUsd(inst) ? (parseNum($('t-rate').value) || 0) : 1;

  // 美元計價時 amount 存的是換匯後的台幣，成本與損益都用它算
  const fallbackAmount = price ? Math.round(quantity * price * (rate || 1)) : 0;

  const record = {
    id: state.editing ? state.editing.id : uuid(),
    instrumentId,
    code: inst ? (inst.code || inst.name) : '',
    date,
    action: isBuy ? BUY : SELL,
    style: chipValue('t-style-chips', 'style') || (state.draft.category === FUND ? '小額' : '單筆'),
    quantity,
    price,
    rate,
    amount: amount || fallbackAmount,
    fee,
    cash,
    note: $('t-note').value.trim(),
  };

  upsert('trades', record);
  closeSheet();
  toast(isBuy ? '記下買進' : '記下賣出');
}

/* ==========================================================================
   配息表單
   ========================================================================== */

function openDividendSheet({ category, record = null, prefill = null }) {
  state.draft = { category };
  state.editing = record ? { entity: 'dividends', id: record.id } : null;

  $('dividend-sheet-title').textContent = `${category} · 配息`;
  $('btn-dividend-delete').hidden = !record;
  showError('dividend-error', '');

  const preset = record || prefill || {};
  fillInstrumentSelect('d-instrument', category, preset.instrumentId || '');

  // 基金的單筆與定期定額配息分開發，ETF 不分
  $('d-style-field').hidden = category !== FUND;
  setChips('d-style-chips', 'dstyle', preset.style ? normalizeStyle(preset.style) : '小額');

  if (record) {
    $('d-exdate').value = record.exDate || '';
    $('d-paydate').value = record.payDate || '';
    $('d-perunit').value = record.perUnit ? fmtNum(record.perUnit, 6) : '';
    $('d-units').value = record.units ? fmtNum(record.units, 4) : '';
    $('d-received').value = record.received ? fmtNum(record.received, 2) : '';
    $('d-note').value = record.note || '';
    $('d-units').dataset.auto = '0';
  } else {
    // 從漏記提醒點進來的話，除息日先填推算出來的那天，持有單位會跟著自動帶入
    $('d-exdate').value = (prefill && prefill.exDate) || '';
    $('d-paydate').value = todayStr();
    for (const id of ['d-perunit', 'd-units', 'd-received', 'd-note']) $(id).value = '';
    $('d-units').dataset.auto = '1';
    if (prefill && prefill.exDate) autofillUnits();

    // 從對帳單匯入：持有單位用通知上的，不用推算的 —— 兩個對不上正好是該注意的地方
    if (prefill && prefill.fromImport) {
      $('d-paydate').value = prefill.payDate || todayStr();
      $('d-perunit').value = prefill.perUnit ? fmtNum(prefill.perUnit, 6) : '';
      $('d-units').value = prefill.units ? fmtNum(prefill.units, 4) : '';
      $('d-units').dataset.auto = '0';
      $('d-received').value = prefill.received ? fmtNum(prefill.received, 2) : '';
      $('d-note').value = prefill.note || '';
    }
  }

  updateDividendHints();
  openSheet('dividend-sheet');
}

/** 選了標的、填了除息日之後，自動帶入當時的持有單位 */
function autofillUnits() {
  if ($('d-units').dataset.auto !== '1') return;
  const instrumentId = $('d-instrument').value;
  if (!instrumentId || instrumentId === '__new') return;

  const date = $('d-exdate').value || $('d-paydate').value || todayStr();
  const style = state.draft.category === FUND ? chipValue('d-style-chips', 'dstyle') : '';
  const units = unitsHeldAt(instrumentId, date, style);
  $('d-units').value = units > 0 ? fmtNum(units, 4) : '';
}

function updateDividendHints() {
  const instrumentId = $('d-instrument').value;
  const inst = instrumentId && instrumentId !== '__new' ? instrumentById(instrumentId) : null;

  const freqHint = $('d-freq-hint');
  if (inst) {
    const last = live('dividends')
      .filter((d) => d.instrumentId === inst.id && d.payDate)
      .sort((a, b) => sortKey(b.payDate).localeCompare(sortKey(a.payDate)))[0];
    freqHint.textContent = [
      inst.frequency || '',
      last ? `上次配息 ${fmtDate(last.payDate)}` : '',
    ].filter(Boolean).join(' · ');
  } else {
    freqHint.textContent = '';
  }

  // 應發 vs 實領：差額就是被扣掉的費用，讓使用者確認數字沒填錯。
  // 不叫「稅費」——實際上多半是每筆固定 10 元的跨行轉帳費，配息金額小的時候
  // 它咬掉的比例很兇（應發 26 元被扣 10 元就是 36%）
  const perUnit = parseNum($('d-perunit').value);
  const units = parseNum($('d-units').value);
  const received = parseNum($('d-received').value);
  const gross = perUnit * units;
  const taxHint = $('d-tax-hint');

  if (gross > 0) {
    let text;
    if (isUsd(inst)) {
      // 美元計價的每單位配息是美元，實領是換匯後的台幣。
      // 配息當天的匯率跟現在不一樣，硬要相減只會得到假的「扣費」，所以只做粗估
      const rate = rateOf(inst.id);
      text = rate > 0
        ? `應發約 ${fmtNum(gross, 2)} 美元（依目前匯率約 ${fmtMoney(gross * rate)}）`
        : `應發約 ${fmtNum(gross, 2)} 美元`;
    } else {
      const diff = gross - received;
      if (!received) text = `應發約 ${fmtMoney(gross)}`;
      else if (diff > 0.5) text = `應發 ${fmtMoney(gross)}，被扣 ${fmtMoney(diff)}`;
      // 實領比應發多，通常是哪個數字填錯了 —— 講出來讓人回頭看一眼
      else if (diff < -0.5) text = `應發 ${fmtMoney(gross)}，實領多了 ${fmtMoney(-diff)}，確認一下`;
      else text = `應發 ${fmtMoney(gross)}，全額入帳`;
    }

    taxHint.textContent = text;
    taxHint.classList.add('is-calc');
  } else {
    taxHint.textContent = '';
    taxHint.classList.remove('is-calc');
  }
}

function submitDividend() {
  const instrumentId = $('d-instrument').value;
  if (!instrumentId || instrumentId === '__new') return showError('dividend-error', '請選擇標的');

  const payDate = $('d-paydate').value;
  if (!payDate) return showError('dividend-error', '請填發放日');

  const received = parseNum($('d-received').value);
  if (!received) return showError('dividend-error', '請填實領金額');

  const inst = instrumentById(instrumentId);
  const record = {
    id: state.editing ? state.editing.id : uuid(),
    instrumentId,
    code: inst ? (inst.code || inst.name) : '',
    style: inst && inst.type === FUND ? (chipValue('d-style-chips', 'dstyle') || '小額') : '',
    exDate: $('d-exdate').value || '',
    payDate,
    perUnit: parseNum($('d-perunit').value),
    units: parseNum($('d-units').value),
    received,
    note: $('d-note').value.trim(),
  };

  upsert('dividends', record);
  closeSheet();
  toast('記下配息');
}

/* ==========================================================================
   入金 / 出金表單
   ========================================================================== */

function openCashSheet({ category, record = null }) {
  state.draft = { category };
  state.editing = record ? { entity: 'cashflows', id: record.id } : null;

  $('cash-sheet-title').textContent = '入金出金';
  $('btn-cash-delete').hidden = !record;
  showError('cash-error', '');

  const account = record ? record.account : ACCOUNT_OF[category] || '券商';
  setChips('c-account-chips', 'account', account);
  setChips('c-action-chips', 'cashaction', record ? record.action : '存入');
  updateCashActionHint();

  if (record) {
    $('c-date').value = record.date === PRE ? '' : record.date;
    $('c-initial').checked = record.date === PRE;
    $('c-amount').value = fmtNum(record.amount, 2);
    $('c-note').value = record.note || '';
  } else {
    $('c-date').value = todayStr();
    $('c-initial').checked = false;
    $('c-amount').value = '';
    $('c-note').value = '';
  }

  syncInitialToggle('c-initial', 'c-date');
  openSheet('cash-sheet');
}

function updateCashActionHint() {
  const action = chipValue('c-action-chips', 'cashaction');
  $('c-action-hint').textContent = action === '交割折讓'
    ? '券商事後退回的手續費折扣，跟存入一樣是錢進帳戶'
    : '';
}

function submitCash() {
  const isInitial = $('c-initial').checked;
  const date = isInitial ? PRE : $('c-date').value;
  if (!date) return showError('cash-error', '請選日期');

  const amount = parseNum($('c-amount').value);
  if (!amount) return showError('cash-error', '請填金額');

  const record = {
    id: state.editing ? state.editing.id : uuid(),
    date,
    account: chipValue('c-account-chips', 'account') || '券商',
    action: chipValue('c-action-chips', 'cashaction') || '存入',
    amount,
    note: $('c-note').value.trim(),
  };

  upsert('cashflows', record);
  closeSheet();
  toast(`記下${record.action}`);
}

/* ==========================================================================
   標的表單
   ========================================================================== */

function openInstrumentSheet({ type, record = null, returnTo = null }) {
  state.draft = { returnTo };
  state.editing = record ? { entity: 'instruments', id: record.id } : null;

  $('instrument-sheet-title').textContent = record ? '編輯標的' : '新增標的';
  $('btn-instrument-delete').hidden = !record;
  $('i-status-field').hidden = !record;
  showError('instrument-error', '');

  setChips('i-type-chips', 'type', record ? record.type : (type || ETF));
  setChips('i-freq-chips', 'freq', record ? (record.frequency || '季配') : '季配');
  setChips('i-status-chips', 'status', record ? (record.status || '持有中') : '持有中');
  setChips('i-currency-chips', 'currency', record ? (record.currency || 'TWD') : 'TWD');

  $('i-code').value = record ? (record.code || '') : '';
  $('i-name').value = record ? (record.name || '') : '';
  $('i-navid').value = record ? (record.navId || '') : '';

  syncCurrencyField();
  openSheet('instrument-sheet');
}

/** 台股 ETF 一定是台幣，只有基金要問計價幣別 */
function syncCurrencyField() {
  const isFund = chipValue('i-type-chips', 'type') === FUND;
  $('i-currency-field').hidden = !isFund;
  $('i-navid-field').hidden = !isFund;
}

function submitInstrument() {
  const name = $('i-name').value.trim();
  if (!name) return showError('instrument-error', '請填名稱');

  const type = chipValue('i-type-chips', 'type') || ETF;
  // 表單上沒有的欄位（備註、建立時間）要沿用原本的，不然編輯一次就被清掉
  const before = state.editing ? instrumentById(state.editing.id) || {} : {};
  const record = {
    ...before,
    id: state.editing ? state.editing.id : uuid(),
    code: $('i-code').value.trim(),
    name,
    type,
    // 台股 ETF 一律台幣
    currency: type === FUND ? (chipValue('i-currency-chips', 'currency') || 'TWD') : 'TWD',
    frequency: chipValue('i-freq-chips', 'freq') || '',
    status: state.editing ? (chipValue('i-status-chips', 'status') || '持有中') : '持有中',
    note: before.note || '',
    // 鉅亨網的代碼大小寫有差（有些是 A1xYzQ 這種），不轉大小寫，只去空白
    navId: type === FUND ? $('i-navid').value.replace(/\s/g, '') : '',
  };
  delete record._synced;
  delete record._op;

  const returnTo = state.draft.returnTo;
  upsert('instruments', record);
  closeSheet();

  // 從交易或配息表單按「＋ 新增標的」進來的，存完就回去並自動選好
  if (returnTo === 'trade') {
    openTradeSheet({ category: record.type, action: state.draft.action || BUY });
    fillInstrumentSelect('t-instrument', record.type, record.id);
  } else if (returnTo === 'dividend') {
    openDividendSheet({ category: record.type });
    fillInstrumentSelect('d-instrument', record.type, record.id);
    autofillUnits();
    updateDividendHints();
  } else {
    toast('標的已儲存');
  }
}

function deleteInstrument(id) {
  const used = live('trades').some((t) => t.instrumentId === id)
    || live('dividends').some((d) => d.instrumentId === id);

  if (used) {
    toast('這個標的還有紀錄，請改成「已出清」');
    return;
  }
  remove('instruments', id);
  remove('prices', id);
  closeSheet();
  toast('標的已刪除');
}

/* ==========================================================================
   現價表單
   ========================================================================== */

function openPriceSheet(instrumentId) {
  const inst = instrumentById(instrumentId);
  if (!inst) return;

  state.draft = { priceId: instrumentId };
  state.editing = null;
  showError('price-error', '');

  const isETF = inst.type === ETF;
  const usd = isUsd(inst);

  $('p-name').textContent = inst.code ? `${inst.code} ${inst.name}` : inst.name;
  $('p-label').textContent = isETF ? '現在股價' : (usd ? '最新淨值（美元）' : '最新淨值');
  $('p-hint').textContent = isETF
    ? '看券商 App 或股價網站的收盤價'
    : '看銀行對帳單或基金平台的最新淨值';

  const row = priceRow(instrumentId);
  $('p-price').value = row && row.price ? fmtNum(row.price, 6) : '';

  // 美元計價的基金要連匯率一起記，不然算不出台幣市值
  $('p-rate-field').hidden = !usd;
  $('p-rate').value = row && row.rate ? fmtNum(row.rate, 4) : '';

  // 填了代號的 ETF、填了淨值代碼的基金才抓得到
  $('btn-fetch-price').hidden = !(isETF ? etfCode(inst) : String(inst.navId || '').trim());
  $('p-hint').classList.remove('is-calc');

  updatePricePreview();
  openSheet('price-sheet');
}

/** 邊填邊試算台幣市值，數字填錯（例如淨值和匯率填反）一眼就看得出來 */
function updatePricePreview() {
  const box = $('p-preview');
  const inst = instrumentById(state.draft.priceId);
  const price = parseNum($('p-price').value);
  const rate = isUsd(inst) ? parseNum($('p-rate').value) : 1;

  const qty = inst ? heldPositions()
    .filter((p) => p.instrument.id === inst.id)
    .reduce((sum, p) => sum + p.qty, 0) : 0;

  if (!price || !rate || !qty) {
    box.hidden = true;
    return;
  }

  const value = qty * price * rate;
  box.hidden = false;
  box.textContent = isUsd(inst)
    ? `${fmtNum(qty, 4)} 單位 × ${fmtNum(price, 4)} × ${fmtNum(rate, 4)} ＝ 市值 ${fmtMoney(value)}`
    : `${fmtNum(qty, 4)} × ${fmtNum(price, 4)} ＝ 市值 ${fmtMoney(value)}`;
}

function submitPrice() {
  const instrumentId = state.draft.priceId;
  const price = parseNum($('p-price').value);
  if (!price) return showError('price-error', '請填價格');

  const inst = instrumentById(instrumentId);
  const usd = isUsd(inst);
  const rate = usd ? parseNum($('p-rate').value) : 1;
  if (usd && !rate) return showError('price-error', '美元計價的基金要填參考匯率');

  upsert('prices', {
    id: instrumentId,
    code: inst ? (inst.code || inst.name) : '',
    price,
    rate,
    updatedAt: new Date().toISOString(),
  });

  closeSheet();
  toast('已更新');
}

/* ==========================================================================
   自動抓現價

   瀏覽器不能直接抓證交所（跨網域會被擋），所以繞到自己的 Apps Script 代抓。
   基金沒有公開的淨值 API，維持手動填。
   ========================================================================== */

async function fetchQuotes(codes) {
  if (!state.apiUrl) throw new Error('請先到設定連線試算表');
  if (!navigator.onLine) throw new Error('目前離線，連不到報價');
  const data = await apiCall({ action: 'quotes', codes });
  return data.quotes || {};
}

/**
 * 拿去證交所查的代號。
 *
 * 試算表曾經把代號當數字存，前面的 0 會被吃掉：00900 變 900、0056 變 56。
 * 本機記得完整代號的裝置看起來正常，但換一台裝置從試算表重新帶資料，拿到的就是 929，
 * 現價和配息都查不到，而且不會報錯。台股 ETF 的代號一定是「00」開頭，所以沒有的就補上。
 */
function etfCode(inst) {
  const code = String((inst && inst.code) || '').trim().toUpperCase();
  if (inst && inst.type === ETF && /^\d{1,4}[A-Z]?$/.test(code) && !code.startsWith('00')) {
    return ('00' + code.replace(/^0+/, '')).replace(/^0{3,}/, '00');
  }
  return code;
}

/** 目前持有、而且填了代號的 ETF —— 沒代號查不了，沒持股也不需要 */
function quotableEtfs() {
  return heldPositions()
    .filter((p) => p.type === ETF)
    .map((p) => p.instrument);
}

/** 持有中、而且填了淨值代碼的基金。同一檔的單筆與定期定額共用一個淨值，所以照標的去重 */
function navFunds() {
  const seen = new Set();
  return heldPositions()
    .filter((p) => p.type === FUND && String(p.instrument.navId || '').trim())
    .map((p) => p.instrument)
    .filter((i) => !seen.has(i.id) && seen.add(i.id));
}

/** 經由後端抓基金淨值與美元匯率。後端還是舊版時丟出 oldBackend，讓上層講清楚要重新部署 */
async function fetchFundNavs(navIds) {
  if (!state.apiUrl) throw new Error('請先到設定連線試算表');
  if (!navigator.onLine) throw new Error('目前離線，連不到報價');
  try {
    return await apiCall({ action: 'fundNavs', navIds });
  } catch (err) {
    if (/未知的操作/.test(err.message || '')) err.oldBackend = true;
    throw err;
  }
}

/**
 * 基金的淨值寫進現價。日期記「那個淨值是哪一天的」而不是抓取時間 ——
 * 境外基金晚一兩天才公布，卡片上看到「淨值 · 9/30」才知道是哪天的。
 * 美元計價的乘當天匯率；這次沒抓到匯率就沿用上次的。
 * 鉅亨網回報的幣別跟標的設定不同時不寫，免得把美元淨值當台幣算。
 */
function applyFundNavs(funds, data) {
  const navs = data.navs || {};
  const usdTwd = Number(data.usdTwd) || 0;
  const done = [];
  const failed = [];
  for (const inst of funds) {
    const got = navs[String(inst.navId).trim()];
    const want = isUsd(inst) ? 'USD' : 'TWD';
    if (!got || !(got.nav > 0) || (got.currency && got.currency !== want)) {
      failed.push(inst.name);
      continue;
    }
    const rate = want === 'USD' ? (usdTwd || rateOf(inst.id)) : 1;
    if (!(rate > 0)) { failed.push(inst.name); continue; }
    upsert('prices', {
      id: inst.id,
      code: inst.code,
      price: got.nav,
      rate,
      updatedAt: `${got.date}T12:00:00+08:00`,
    }, { flush: false });
    done.push(inst.name);
  }
  return { done, failed };
}

async function refreshEtfPrices() {
  const etfs = quotableEtfs().filter((i) => etfCode(i));
  const funds = navFunds();

  if (!etfs.length && !funds.length) {
    toast(quotableEtfs().length ? '請先幫 ETF 填代號' : '沒有可以自動更新的標的');
    return;
  }

  const btn = $('btn-refresh-prices');
  btn.disabled = true;
  $('quote-btn-text').textContent = '查詢中…';

  const parts = [];
  const failed = [];
  try {
    if (etfs.length) {
      const quotes = await fetchQuotes(etfs.map(etfCode));
      let updated = 0;
      for (const inst of etfs) {
        const quote = quotes[etfCode(inst)];
        if (!quote || !quote.price) {
          failed.push(etfCode(inst));
          continue;
        }
        upsert('prices', {
          id: inst.id,
          code: inst.code,
          price: quote.price,
          rate: 1,          // 台股一律台幣
          updatedAt: new Date().toISOString(),
        }, { flush: false });
        updated++;
      }
      if (updated) parts.push(`ETF ${updated} 檔`);
    }

    // 基金分開抓：後端還沒更新的話，ETF 至少照樣能用
    if (funds.length) {
      try {
        const res = applyFundNavs(funds, await fetchFundNavs(funds.map((i) => i.navId)));
        if (res.done.length) parts.push(`基金 ${res.done.length} 檔`);
        failed.push(...res.failed);
      } catch (err) {
        failed.push(err.oldBackend ? '基金（要先重新部署 Code.gs）' : `基金（${err.message || '查詢失敗'}）`);
      }
    }

    flushChanges();
    if (!parts.length) toast(`查不到：${failed.join('、')}`);
    else toast(`已更新 ${parts.join('、')}${failed.length ? `，查不到 ${failed.join('、')}` : ''}`);
  } catch (err) {
    toast(err.message || '查詢失敗');
  } finally {
    btn.disabled = false;
    $('quote-btn-text').textContent = '更新現價';
    renderHoldings();
  }

  // 配息公告一起抓。分開呼叫：後端還沒更新的話，至少現價照樣能用
  refreshEtfDividends({ quiet: true });
}

/** 現價表單裡的單檔抓取 */
async function fetchOnePrice() {
  const inst = instrumentById(state.draft.priceId);
  if (!inst) return;

  if (inst.type === FUND) return fetchOneFundNav(inst);

  const code = etfCode(inst);
  if (!code) return showError('price-error', '這檔沒有填代號，請手動輸入價格');

  const btn = $('btn-fetch-price');
  btn.disabled = true;
  $('fetch-price-text').textContent = '查詢中…';
  showError('price-error', '');

  try {
    const quotes = await fetchQuotes([code]);
    const quote = quotes[code.toUpperCase()];
    if (!quote || !quote.price) {
      showError('price-error', `查不到 ${code} 的報價，請手動輸入`);
      return;
    }
    $('p-price').value = fmtNum(quote.price, 4);
    $('p-hint').textContent = `${quote.source}${quote.time ? ` · ${quote.time}` : ''}`;
    $('p-hint').classList.add('is-calc');
  } catch (err) {
    showError('price-error', err.message || '查詢失敗');
  } finally {
    btn.disabled = false;
    $('fetch-price-text').textContent = '自動抓取';
  }
}

/** 現價表單裡的單檔抓取（基金）：填淨值和匯率，使用者按儲存才寫入 */
async function fetchOneFundNav(inst) {
  const btn = $('btn-fetch-price');
  btn.disabled = true;
  $('fetch-price-text').textContent = '查詢中…';
  showError('price-error', '');
  try {
    const data = await fetchFundNavs([inst.navId]);
    const got = (data.navs || {})[String(inst.navId).trim()];
    if (!got) return showError('price-error', `鉅亨網查不到 ${inst.navId}，請手動輸入`);
    $('p-price').value = fmtNum(got.nav, 4);
    if (isUsd(inst) && Number(data.usdTwd) > 0) $('p-rate').value = fmtNum(data.usdTwd, 4);
    $('p-hint').textContent = `鉅亨網 · ${fmtDate(got.date)} 的淨值`;
    $('p-hint').classList.add('is-calc');
    updatePricePreview();
  } catch (err) {
    showError('price-error', err.oldBackend ? '要先重新部署 Code.gs（後端 v20）才抓得到基金淨值' : (err.message || '查詢失敗'));
  } finally {
    btn.disabled = false;
    $('fetch-price-text').textContent = '自動抓取';
  }
}

/* ==========================================================================
   寫入（本機先行，再排隊同步）
   ========================================================================== */

/** 存檔、重畫、排隊同步。批次寫入時最後呼叫一次就好 */
function flushChanges() {
  saveLocal();
  render();
  refreshSyncChip();
  sync();
}

function upsert(entity, record, { flush = true } = {}) {
  const list = state[entity];
  const index = list.findIndex((r) => r.id === record.id);

  if (index === -1) {
    list.push({ ...record, _op: 'create', createdAt: new Date().toISOString() });
  } else {
    const existing = list[index];
    list[index] = {
      ...existing,
      ...record,
      _op: existing._op === 'create' ? 'create' : 'update',
    };
  }

  if (flush) flushChanges();
}

function remove(entity, id) {
  const list = state[entity];
  const index = list.findIndex((r) => r.id === id);
  if (index === -1) return;

  if (!list[index]._synced) {
    // 還沒上傳過，直接從本機拿掉就好
    list.splice(index, 1);
  } else {
    list[index]._op = 'delete';
  }

  flushChanges();
}

/* ==========================================================================
   編輯既有紀錄
   ========================================================================== */

function editEntry(entity, id) {
  const record = state[entity].find((r) => r.id === id);
  if (!record) return;

  if (entity === 'trades') {
    const inst = instrumentById(record.instrumentId);
    openTradeSheet({
      category: inst ? inst.type : ETF,
      action: record.action === SELL ? SELL : BUY,
      record,
    });
  } else if (entity === 'dividends') {
    const inst = instrumentById(record.instrumentId);
    openDividendSheet({ category: inst ? inst.type : ETF, record });
  } else if (entity === 'cashflows') {
    openCashSheet({ category: record.account === '基金' ? FUND : ETF, record });
  }
}

function deleteEditing(entity) {
  if (!state.editing || state.editing.entity !== entity) return;
  remove(entity, state.editing.id);
  closeSheet();
  toast('已刪除');
}

/* ==========================================================================
   匯出
   ========================================================================== */

function downloadCsv(filename, rows) {
  const csv = rows.map((row) => row.map((cell) => {
    const text = String(cell === null || cell === undefined ? '' : cell);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',')).join('\n');

  // BOM：Excel 沒有它會把中文顯示成亂碼
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportTrades() {
  const rows = [['日期', '類型', '標的', '動作', '型態', '數量', '單價', '金額', '手續費', '帳戶金額', '備註']];
  for (const t of live('trades').sort((a, b) => sortKey(a.date).localeCompare(sortKey(b.date)))) {
    const inst = instrumentById(t.instrumentId);
    rows.push([
      t.date === PRE ? PRE_LABEL : t.date,
      inst ? inst.type : '',
      instrumentName(t.instrumentId),
      t.action, t.style || '',
      t.quantity, t.price, t.amount, t.fee, t.cash, t.note || '',
    ]);
  }
  downloadCsv(`存錢筒-交易-${todayStr()}.csv`, rows);
}

function exportDividends() {
  const rows = [['發放日', '除息日', '類型', '標的', '每單位配息', '持有單位', '應發金額', '實領金額', '備註']];
  for (const d of live('dividends').sort((a, b) => sortKey(a.payDate).localeCompare(sortKey(b.payDate)))) {
    const inst = instrumentById(d.instrumentId);
    rows.push([
      d.payDate, d.exDate || '',
      inst ? inst.type : '',
      instrumentName(d.instrumentId),
      d.perUnit, d.units,
      Math.round((Number(d.perUnit) || 0) * (Number(d.units) || 0) * 100) / 100,
      d.received, d.note || '',
    ]);
  }
  downloadCsv(`存錢筒-配息-${todayStr()}.csv`, rows);
}

/* ==========================================================================
   主題
   ========================================================================== */

/* ==========================================================================
   報表頁：顯示哪些區塊、怎麼排

   每張卡片有 data-block，順序和隱藏的清單存在這台裝置（跟主題、持股的顯示欄位一樣）。
   排序是直接搬動 DOM：卡片本身怎麼畫完全不用改。

   「隱藏」用 class（is-off）而不是 hidden 屬性 —— 行事曆、投入佔比沒資料時
   自己會設 hidden，兩件事要分開，不然使用者打開的區塊會被程式關掉、或反過來。
   ========================================================================== */

/** 只留認得的區塊；存過順序之後才新增的區塊接在最後、預設顯示 */
function normalizeReportBlocks(saved) {
  const keys = REPORT_BLOCKS.map((b) => b.key);
  const order = Array.isArray(saved && saved.order) ? saved.order.filter((k) => keys.includes(k)) : [];
  for (const k of keys) if (!order.includes(k)) order.push(k);
  const hidden = Array.isArray(saved && saved.hidden) ? saved.hidden.filter((k) => keys.includes(k)) : [];
  // 全部藏起來的話整頁空白，看起來像壞掉 —— 至少留第一個
  if (hidden.length >= keys.length) hidden.splice(hidden.indexOf(order[0]), 1);
  return { order, hidden };
}

function saveReportBlocks() {
  try { localStorage.setItem(LS.reportBlocks, JSON.stringify(state.reportBlocks)); } catch (err) { /* 無妨 */ }
  applyReportBlocks();
}

function applyReportBlocks() {
  const page = $('page-report');
  for (const key of state.reportBlocks.order) {
    const el = page.querySelector(`[data-block="${key}"]`);
    if (!el) continue;
    page.appendChild(el);   // 依序搬到最後面，搬完就是新的順序
    el.classList.toggle('is-off', state.reportBlocks.hidden.includes(key));
  }
}

function openBlocksSheet() {
  renderBlockList();
  openSheet('blocks-sheet');
}

function renderBlockList() {
  const byKey = Object.fromEntries(REPORT_BLOCKS.map((b) => [b.key, b]));
  $('block-list').innerHTML = state.reportBlocks.order.map((key) => {
    const b = byKey[key];
    const on = !state.reportBlocks.hidden.includes(key);
    return `
      <div class="block-row" data-key="${key}">
        <label class="toggle block-row__toggle">
          <input type="checkbox" data-block-toggle="${key}" ${on ? 'checked' : ''}>
          <span class="toggle__box" aria-hidden="true"></span>
          <span class="block-row__label">${b.label}${b.hint ? `<small>${b.hint}</small>` : ''}</span>
        </label>
        <button class="block-row__handle" type="button" data-drag-handle
                aria-label="${b.label}：拖曳或用上下鍵排順序">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">
            <path d="M5 8h14M5 12h14M5 16h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
        </button>
      </div>`;
  }).join('');
}

/** 照清單現在的樣子存順序 */
function saveBlockOrderFromList() {
  state.reportBlocks.order = [...$('block-list').querySelectorAll('.block-row')].map((r) => r.dataset.key);
  saveReportBlocks();
}

/**
 * 按住 ≡ 上下拖。拖過相鄰那一列的一半就跟它換位置，放手才存。
 * 用 pointer events，滑鼠和手指同一套；把手設了 touch-action: none，拖的時候頁面不會跟著捲。
 */
function bindBlockDrag(list) {
  let row = null;
  let startY = 0;
  let pointerId = null;

  const follow = (y) => { row.style.transform = `translateY(${y - startY}px)`; };

  list.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('[data-drag-handle]');
    if (!handle) return;
    e.preventDefault();
    row = handle.closest('.block-row');
    pointerId = e.pointerId;
    startY = e.clientY;
    handle.setPointerCapture(pointerId);
    row.classList.add('is-dragging');
  });

  list.addEventListener('pointermove', (e) => {
    if (!row || e.pointerId !== pointerId) return;
    const dy = e.clientY - startY;
    const next = row.nextElementSibling;
    const prev = row.previousElementSibling;
    if (next && dy > next.offsetHeight / 2) {
      list.insertBefore(next, row);
      startY += next.offsetHeight;   // 換完位置，起點跟著移，列才不會跳
    } else if (prev && dy < -prev.offsetHeight / 2) {
      list.insertBefore(row, prev);
      startY -= prev.offsetHeight;
    }
    follow(e.clientY);
  });

  const end = (e) => {
    if (!row || e.pointerId !== pointerId) return;
    row.style.transform = '';
    row.classList.remove('is-dragging');
    row = null;
    saveBlockOrderFromList();
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);

  // 鍵盤：把手拿到焦點時，上下鍵一次移一格
  list.addEventListener('keydown', (e) => {
    const handle = e.target.closest('[data-drag-handle]');
    if (!handle || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const r = handle.closest('.block-row');
    if (e.key === 'ArrowUp' && r.previousElementSibling) list.insertBefore(r, r.previousElementSibling);
    if (e.key === 'ArrowDown' && r.nextElementSibling) list.insertBefore(r.nextElementSibling, r);
    handle.focus();
    saveBlockOrderFromList();
  });
}

/* ==========================================================================
   ETF 配息公告（證交所「ETF 分配收益」）

   每一期的除息日、發放日、每單位配息。已公告但金額還沒出來的下一期也有（perUnit 是 null）。
   瀏覽器不能直接連證交所，跟現價一樣由 Apps Script 代抓；抓到的存在這台裝置，
   不寫進試算表 —— 那是公開資料，不是使用者的紀錄。

   三個地方用到：
     報表頁的「ETF 配息行事曆」
     每一期可以直接「記下」，除息日、發放日、每股、持有股數都先填好
     漏記提醒：公告涵蓋的那一年直接拿公告對，不用再照頻率猜
   ========================================================================== */

/** 行事曆往回看幾個月（以除息日算）。三個月列起來太長，使用者要的是最近兩個月 */
const DIVCAL_LOOKBACK_MONTHS = 2;

function addDays(ymd, n) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return toYmd(new Date(y, m - 1, d + n));
}

/** 除息日前一天還持有的才領得到 */
const dayBefore = (ymd) => addDays(ymd, -1);

const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

/**
 * 這一檔的公告，外加公告涵蓋的起點（抓的時候往回抓一年）。
 * 沒抓過、或上次抓失敗的，回 null —— 那就退回照頻率推算，不要當成「沒有配息」。
 */
function officialDividends(inst) {
  if (inst && inst.type === FUND) return fundOfficialDividends(inst);
  if (!inst || inst.type !== ETF) return null;
  const code = etfCode(inst);
  const rows = state.etfDiv.byCode[code];
  if (!code || !Array.isArray(rows) || !state.etfDiv.fetchedAt) return null;

  const fetched = new Date(state.etfDiv.fetchedAt);
  const since = toYmd(new Date(fetched.getFullYear() - 1, fetched.getMonth(), 1));
  return { rows: rows.filter((r) => r.exDate), since };
}

/**
 * 基金的配息紀錄，轉成跟 ETF 公告一樣的樣子。三件事跟 ETF 不同：
 *
 *   日期：使用者一直把銀行通知上的「基準日」記在「除息日」那一欄，所以這裡也拿基準日當 exDate，
 *         兩邊才對得起來（真正的除息日通常是隔一個營業日，留在 realExDate）。
 *   發放日：鉅亨網沒有。照使用者這一檔過去「基準日 → 入帳」隔幾天推，沒紀錄就 6 天，標成推估。
 *   金額：美國註冊的基金銀行會先扣 30% 預扣稅，通知上的每單位是 0.7 倍。
 *         拿使用者記過的配息去比，大約是 0.7 倍就乘 0.7。
 *
 * 鉅亨網只有配過的、沒有預告。還持有的，照頻率推一期「預計」（金額待公告）放在最後。
 */
function fundOfficialDividends(inst) {
  const navId = String(inst.navId || '').trim();
  const raw = navId ? state.fundDiv.byNavId[navId] : null;
  if (!Array.isArray(raw) || !state.fundDiv.fetchedAt) return null;

  const mine = live('dividends').filter((d) => d.instrumentId === inst.id);
  const lag = fundPayLag(mine);
  const factor = fundTaxFactor(mine, raw);

  const rows = raw.filter((r) => r.recordDate).map((r) => ({
    exDate: r.recordDate,
    realExDate: r.exDate,
    payDate: addDays(r.recordDate, lag),
    payEstimated: true,
    perUnit: r.perUnit > 0 ? Math.round(r.perUnit * factor * 1e6) / 1e6 : r.perUnit,
  })).sort((a, b) => a.exDate.localeCompare(b.exDate));

  // 下一期：照頻率往後推。過去的日子都差不多（例如每月 14 號前後），推出來也會落在那附近
  const months = DIVIDEND_GAP[divFrequency(inst, rows)];
  const last = rows[rows.length - 1];
  if (months && last) {
    const next = toYmd(addMonths(last.exDate, months));
    if (next > todayStr()) {
      rows.push({ exDate: next, payDate: addDays(next, lag), payEstimated: true, perUnit: null, predicted: true });
    }
  }

  const since = rows.length ? rows[0].exDate : todayStr();
  return { rows, since, taxed: factor < 1 };
}

/** 這一檔過去「基準日 → 入帳」隔幾天（取中位數）。沒紀錄就 6 天 —— 實際資料裡基金多半 5～7 天 */
function fundPayLag(mine) {
  const gaps = mine.filter((d) => d.exDate && d.payDate)
    .map((d) => daysBetween(d.exDate, d.payDate))
    .filter((n) => n >= 0 && n <= 30)
    .sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : 6;
}

/** 使用者記的每單位 ÷ 基金公司公布的每單位，中位數落在 0.7 左右就是要扣 30% 的那種 */
function fundTaxFactor(mine, raw) {
  const ratios = [];
  for (const d of mine) {
    if (!(Number(d.perUnit) > 0)) continue;
    const r = raw.find((x) => x.recordDate === d.exDate && x.perUnit > 0);
    if (r) ratios.push(Number(d.perUnit) / r.perUnit);
  }
  if (!ratios.length) return 1;
  ratios.sort((a, b) => a - b);
  const mid = ratios[Math.floor(ratios.length / 2)];
  return mid > 0.62 && mid < 0.78 ? 0.7 : 1;
}

/**
 * 公告的這一期，使用者記了沒有。
 * 使用者記的發放日常是「錢入帳那天」，會跟公告差個一兩天，所以放寬到一週。
 * 基金的單筆與定期定額同一天各配一次，要看型態，不然記了一邊會把另一邊也當成記過了。
 * 基金的發放日是推估的，不拿來比。
 */
function recordedDividend(inst, row, style) {
  return live('dividends').find((d) => d.instrumentId === inst.id
    && (!style || normalizeStyle(d.style) === normalizeStyle(style))
    && (
      (d.exDate && Math.abs(daysBetween(d.exDate, row.exDate)) <= 3)
      || (!row.payEstimated && d.payDate && row.payDate && Math.abs(daysBetween(d.payDate, row.payDate)) <= 7)
    )) || null;
}

/** 要抓哪幾檔：有代號的 ETF，包括出清的（漏記提醒要對得到出清前那幾期） */
function etfCodesForDividends() {
  return [...new Set(live('instruments')
    .filter((i) => i.type === ETF && etfCode(i))
    .map(etfCode))];
}

/** 要抓配息的基金：填了淨值代碼的，包括出清的（漏記提醒要對得到出清前那幾期） */
function fundNavIdsForDividends() {
  return [...new Set(live('instruments')
    .filter((i) => i.type === FUND && String(i.navId || '').trim())
    .map((i) => String(i.navId).trim()))];
}

/**
 * ETF 的公告和基金的配息紀錄一起抓，但分開呼叫：
 * 後端還是舊版（不認得 fundDividends）的話，ETF 至少照樣能更新。
 */
async function refreshEtfDividends({ quiet = false } = {}) {
  const codes = etfCodesForDividends();
  const navIds = fundNavIdsForDividends();
  if (!codes.length && !navIds.length) {
    if (!quiet) toast('請先幫 ETF 填代號，或幫基金填淨值代碼');
    return;
  }
  if (!state.apiUrl) {
    if (!quiet) toast('請先到設定連線試算表');
    return;
  }

  const btn = $('btn-divcal-refresh');
  btn.disabled = true;
  const parts = [];
  const errors = [];
  let oldBackend = false;
  const fetchOne = async (action, payload, save, label) => {
    try {
      const got = (await apiCall({ action, ...payload })).dividends || {};
      save(got);
      parts.push(`${label} ${Object.keys(got).length} 檔`);
    } catch (err) {
      if (/未知的操作/.test(err.message || '')) oldBackend = true;
      else errors.push(err.message || '查詢失敗');
    }
  };

  try {
    if (codes.length) {
      await fetchOne('etfDividends', { codes }, (got) => {
        // 某一檔這次沒抓到就留著上次的，不要整個清掉
        state.etfDiv = { fetchedAt: new Date().toISOString(), byCode: { ...state.etfDiv.byCode, ...got } };
        try { localStorage.setItem(LS.etfDividends, JSON.stringify(state.etfDiv)); } catch (err) { /* 無妨 */ }
      }, 'ETF');
    }
    if (navIds.length) {
      await fetchOne('fundDividends', { navIds }, (got) => {
        state.fundDiv = { fetchedAt: new Date().toISOString(), byNavId: { ...state.fundDiv.byNavId, ...got } };
        try { localStorage.setItem(LS.fundDividends, JSON.stringify(state.fundDiv)); } catch (err) { /* 無妨 */ }
      }, '基金');
    }
    // 後端還是舊版的話，講清楚要做什麼，不要只丟「未知的操作」
    if (oldBackend) toast('配息資料要先更新後端：貼上新版 Code.gs 並重新部署');
    else if (errors.length && !quiet) toast(errors[0]);
    else if (!quiet) toast(`已更新配息：${parts.join('、')}`);
  } finally {
    btn.disabled = false;
    render();
  }
}

/**
 * 行事曆的每一列：照除息日排，最近兩個月（以除息日算）到未來。
 * 除息前一天沒持有的那期領不到，就不列 —— 不相干的列只會讓人找不到重點。
 */
function divCalendarEntries() {
  const today = todayStr();
  const from = toYmd(addMonths(today, -DIVCAL_LOOKBACK_MONTHS));
  const out = [];

  for (const inst of live('instruments').filter((i) => i.type === ETF || i.type === FUND)) {
    const official = officialDividends(inst);
    if (!official) continue;
    // 基金的單筆與定期定額是兩筆各自的投資，配息也分開發，分兩列
    const styles = inst.type === FUND ? ['小額', '單筆'] : [''];
    for (const row of official.rows) {
      if (row.exDate < from) continue;
      for (const style of styles) {
        const units = unitsHeldAt(inst.id, dayBefore(row.exDate), style || undefined);
        if (units <= EPS) continue;
        out.push({ inst, row, units, style, recorded: row.predicted ? null : recordedDividend(inst, row, style) });
      }
    }
  }
  return out.sort((a, b) => a.row.exDate.localeCompare(b.row.exDate)
    || (a.row.payDate || '').localeCompare(b.row.payDate || ''));
}

let divCalShown = [];

/**
 * 月配、季配、半年配…。標的上填的優先；沒填的話，從公告的除息間隔推：
 * 相鄰兩期的間隔取中位數，1 個月左右是月配、3 個月季配，依此類推。
 */
function divFrequency(inst, rows) {
  if (inst.frequency && inst.frequency !== '不配息') return inst.frequency;
  const official = rows ? { rows } : officialDividends(inst);
  const dates = official ? official.rows.filter((r) => !r.predicted).map((r) => r.exDate).sort() : [];
  if (dates.length < 2) return '';
  const gaps = dates.slice(1).map((d, i) => ymNumber(d) - ymNumber(dates[i])).sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)];
  return mid <= 1 ? '月配' : mid <= 4 ? '季配' : mid <= 8 ? '半年配' : '年配';
}

function renderDivCalendar() {
  const card = $('divcal-card');
  const show = etfCodesForDividends().length > 0 || fundNavIdsForDividends().length > 0;
  card.hidden = !show;
  if (!show) return;

  const today = todayStr();
  const fetched = [state.etfDiv.fetchedAt, state.fundDiv.fetchedAt].filter(Boolean).sort().pop() || '';
  $('divcal-sub').textContent = fetched
    ? `ETF 照證交所公告、基金照鉅亨網 · 約可領＝每單位 × 持有 · ${fmtStamp(fetched)} 更新`
    : '還沒抓過。按「更新」抓配息資料，按「更新現價」時也會一起抓。';

  divCalShown = divCalendarEntries();

  // 持有中、卻沒有資料 —— 多半是這次沒抓到，不講的話使用者會以為它這期沒配
  const held = heldPositions();
  const missing = fetched
    ? [...new Set(held.filter((p) => (p.type === ETF || String(p.instrument.navId || '').trim())
        && p.instrument.frequency !== '不配息' && !officialDividends(p.instrument))
      .map((p) => (p.type === ETF ? etfCode(p.instrument) : p.instrument.name)))]
    : [];
  // 沒填淨值代碼的基金查不到，講一聲，免得以為它這期沒配
  const noId = [...new Set(held.filter((p) => p.type === FUND && !String(p.instrument.navId || '').trim()
    && p.instrument.frequency !== '不配息').map((p) => p.instrument.name))];
  const notes = (missing.length ? `<p class="hint hint--warn">這幾檔沒抓到配息資料：${escapeHtml(missing.join('、'))}。按「更新」再試一次。</p>` : '')
    + (noId.length ? `<p class="hint">${escapeHtml(noId.join('、'))} 沒填淨值代碼，不會出現在這裡。</p>` : '');

  if (fetched && !divCalShown.length) {
    $('divcal-list').innerHTML = '<p class="hint">最近沒有你持有的配息。</p>' + notes;
    return;
  }

  let html = '';
  let markedToday = false;
  divCalShown.forEach((e, i) => {
    // 「今天」那條線：上面是已經除息（基準日）過的，下面是還沒到的
    if (!markedToday && e.row.exDate > today) {
      html += `<div class="divcal__today"><span>今天 ${fmtDate(today)}</span></div>`;
      markedToday = true;
    }
    const isFund = e.inst.type === FUND;
    const pending = e.row.perUnit === null || e.row.perUnit === undefined;
    const paid = e.row.payDate && e.row.payDate <= today;
    // 美元計價的基金，金額要乘匯率才是台幣（用最近一次現價的匯率）
    const rate = isFund && isUsd(e.inst) ? rateOf(e.inst.id) : 1;

    // 記過的只在日期後面小小標一下，不另佔一行 —— 過去幾期大多是記過的，每列多一行會拉得很長
    const done = e.recorded ? ' · <span class="divcal__done">已記 ✓</span>' : '';
    const act = !e.recorded && !pending && e.row.perUnit > 0 && paid && rate > 0
      ? `<button class="divcal__rec" type="button" data-divcal="${i}">記下</button>` : '';

    let amount = '<strong class="divcal__pending">待公告</strong>';
    if (!pending) amount = rate > 0 ? `<strong>約 ${fmtMoney(e.row.perUnit * e.units * rate)}</strong>` : '<strong>—</strong>';

    const unit = isFund ? `${fmtNum(e.units, 3)} 單位` : fmtQty(ETF, e.units);
    const styleText = isFund ? styleLabel(e.style, FUND) : '';
    let per = styleText;
    if (!pending) {
      per = `每單位 ${fmtNum(e.row.perUnit, 6)}${isFund && isUsd(e.inst) ? ' 美元' : ''} × ${unit}${styleText ? ` · ${styleText}` : ''}`;
    }

    // 基金照使用者的記法寫「基準日」；發放日是推估的，前面加「約」
    let dates = `除息 ${fmtDate(e.row.exDate)} · 發放 ${fmtDate(e.row.payDate)}`;
    if (isFund) {
      dates = e.row.predicted
        ? `預計基準 ${fmtDate(e.row.exDate)} 前後`
        : `基準 ${fmtDate(e.row.exDate)} · 發放 約 ${fmtDate(e.row.payDate)}`;
    }

    const code = isFund ? String(e.inst.code || '') : etfCode(e.inst);
    const freq = divFrequency(e.inst);

    html += `
      <div class="divcal__row ${e.row.exDate <= today ? 'is-past' : ''}">
        <div class="divcal__line">
          <span class="divcal__name">
            <span class="divcal__nm">${escapeHtml(e.inst.name)}</span>
            ${code ? `<span class="divcal__code">${escapeHtml(code)}</span>` : ''}
            ${freq ? `<span class="divcal__freq">${freq}</span>` : ''}
          </span>
          <span class="divcal__amt">${amount}</span>
        </div>
        <div class="divcal__line">
          <span class="divcal__dates">${dates}${done}</span>
          <span class="divcal__per">${escapeHtml(per)}</span>
        </div>
        ${act ? `<span class="divcal__act">${act}</span>` : ''}
      </div>`;
  });
  if (!markedToday && divCalShown.length) {
    html += `<div class="divcal__today"><span>今天 ${fmtDate(today)}</span></div>`;
  }
  $('divcal-list').innerHTML = html + notes;
}

/**
 * 從公告記一筆配息：日期、每股、持有股數照公告與紀錄填好。
 * 實領先填「每股 × 股數」，實際入帳常被扣掉 10 元匯費或補充保費，使用者照存摺改。
 */
function recordOfficialDividend(inst, row, style = '') {
  const isFund = inst.type === FUND;
  const units = unitsHeldAt(inst.id, dayBefore(row.exDate), isFund ? style : undefined);
  // 美元計價的基金，實領先用最近一次現價的匯率估
  const rate = isFund && isUsd(inst) ? (rateOf(inst.id) || 1) : 1;
  openDividendSheet({
    category: inst.type,
    prefill: {
      fromImport: true,
      instrumentId: inst.id,
      style: isFund ? style : '',
      exDate: row.exDate,
      payDate: row.payDate,
      perUnit: row.perUnit,
      units,
      received: Math.round(row.perUnit * units * rate),
      // 基金的發放日和匯率是推估的，提醒照存摺改
      note: isFund ? '發放日與匯率為推估，請照入帳改' : '',
    },
  });
}

/* ==========================================================================
   從對帳單 PDF 匯入

   選檔 → 解密碼 → pdf.js 取出每段文字和它的座標 → 認出是哪種單據、拆出欄位
   → 列出清單（標出哪些已經記過）→ 點一筆打開「填好的表單」→ 使用者按儲存。

   **不直接寫入。** 抓錯的數字不會跟任何東西矛盾，只會安靜地變成一個
   看起來很合理的錯數字 —— 讓人看一眼再存，成本幾乎是零。

   欄位不是照「第幾個數字」抓，而是照表頭：每個值對到水平位置最近的欄名。
   銀行把欄位挪一下、多一欄少一欄，只要欄名還在就抓得到。

   目前認得：
     合作金庫  基金申購分配通知、基金除息通知
     台新證券  成交資料（ETF 買賣）

   整個過程都在這台手機上，PDF 不會送到任何地方，也不會被保存。
   ========================================================================== */

const PDFJS_URL = 'vendor/pdfjs/pdf.min.mjs';
const PDFJS_WORKER_URL = 'vendor/pdfjs/pdf.worker.min.mjs';
let pdfjs = null;

/** 1.8MB，只在真的要匯入時才載入，平常開 App 不用付這個代價 */
async function loadPdfjs() {
  if (pdfjs) return pdfjs;
  pdfjs = await import(new URL(PDFJS_URL, location.href).href);
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(PDFJS_WORKER_URL, location.href).href;
  return pdfjs;
}

function savedPdfPasswords() {
  try { return JSON.parse(localStorage.getItem(LS.pdfPasswords) || '[]'); } catch (err) { return []; }
}

/** 券商和銀行的密碼不一樣，所以記一小串，新的排前面 */
function rememberPdfPassword(password) {
  const list = [password, ...savedPdfPasswords().filter((p) => p !== password)].slice(0, 5);
  try { localStorage.setItem(LS.pdfPasswords, JSON.stringify(list)); } catch (err) { /* 無妨 */ }
}

/** 依序試：剛輸入的、沒有密碼、記住的那幾組。全部不對就回 null，交給畫面去問 */
async function openPdf(bytes, typed) {
  const lib = await loadPdfjs();
  const tries = [...new Set([typed, '', ...savedPdfPasswords()].filter((p) => typeof p === 'string'))];
  for (const password of tries) {
    try {
      // pdf.js 會把傳進去的 buffer 轉給 worker，原本那份就空了 —— 每試一次都要給新的一份
      const doc = await lib.getDocument({ data: bytes.slice(), password, isEvalSupported: false }).promise;
      return { doc, password };
    } catch (err) {
      if (err && err.name === 'PasswordException') continue;
      throw err;
    }
  }
  return null;
}

/** 每一段文字和它在頁面上的位置。y 是由下往上數的 */
async function pdfItems(doc) {
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    for (const it of content.items) {
      const s = (it.str || '').trim();
      if (s) out.push({ page: n, x: it.transform[4], y: it.transform[5], w: it.width, s });
    }
  }
  return out;
}

const nearY = (a, b, tol = 2.5) => Math.abs(a - b) <= tol;
const centerX = (item) => item.x + item.w / 2;

/**
 * 表格的一列 → { 欄名: [值…] }，值對到水平位置最近的欄名。
 *
 * 表頭常是上下兩層疊在同一格（申購日期／分配日期），資料也是上下兩行：
 * 上面那行只對上層和單層的欄名，下面那行只對下層的。
 */
function mapRow(header, rowItems, anchorY) {
  const ys = header.map((h) => h.y);
  const top = Math.max(...ys);
  const bottom = Math.min(...ys);
  const twoLevel = top - bottom > 6;
  const level = (h) => {
    if (!twoLevel) return 'mid';
    if (nearY(h.y, top)) return 'top';
    if (nearY(h.y, bottom)) return 'bottom';
    return 'mid';
  };

  const rec = {};
  for (const item of rowItems) {
    const upper = nearY(item.y, anchorY, 3);
    const cands = header.filter((h) => (upper ? level(h) !== 'bottom' : level(h) !== 'top'));
    if (!cands.length) continue;
    const cx = centerX(item);
    const best = cands.reduce((a, b) => (Math.abs(centerX(b) - cx) < Math.abs(centerX(a) - cx) ? b : a));
    (rec[best.s] = rec[best.s] || []).push(item.s);
  }
  return rec;
}

const firstOf = (rec, label) => ((rec[label] || [])[0] || '').trim();
const pad2 = (n) => String(n).padStart(2, '0');

/** 民國年：113/01/02 → 2024-01-02 */
function rocDate(text) {
  const m = /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/.exec(text || '');
  return m ? `${Number(m[1]) + 1911}-${pad2(m[2])}-${pad2(m[3])}` : '';
}

/** 「TWD 1,234.00」「$ -500」→ { cur, n } */
function moneyOf(text) {
  const m = /^([A-Z]{3})?\s*\$?\s*(-?[\d,]+(?:\.\d+)?)$/.exec((text || '').trim());
  return m ? { cur: m[1] || '', n: parseNum(m[2]) } : { cur: '', n: 0 };
}

/** 外幣的金額換成台幣。台幣帳戶扣款，存錢筒的金額一律記台幣 */
const inTwd = (money, rate) => (money.cur && money.cur !== 'TWD' ? Math.round(money.n * rate) : money.n);

/* ---------- 合作金庫：基金交易報告書 ---------- */

/**
 * 一份報告書裡有好幾段「…通知」，每段一張表。
 * 每一筆從最左邊的六位數序號開始，佔上下兩行。
 */
function bankSections(items) {
  const out = [];
  for (const page of new Set(items.map((i) => i.page))) {
    const its = items.filter((i) => i.page === page);
    const titles = its.filter((i) => /通知$/.test(i.s) && i.s.length <= 12).sort((a, b) => b.y - a.y);
    // 頁尾的「１、國內基金下單…」那串說明不是表格
    const foot = Math.max(-Infinity, ...its.filter((i) => /^[１1]、/.test(i.s)).map((i) => i.y));

    titles.forEach((title, k) => {
      const floor = k + 1 < titles.length ? titles[k + 1].y : foot;
      const body = its.filter((i) => i.y < title.y - 1 && i.y > floor + 1);
      const anchors = body.filter((i) => /^\d{6}$/.test(i.s) && i.x < 60).sort((a, b) => b.y - a.y);
      if (!anchors.length) return;

      const header = body.filter((i) => i.y > anchors[0].y + 4);
      const records = anchors.map((a, j) => {
        const next = anchors[j + 1];
        const row = body.filter((i) => i.y <= a.y + 3 && i.y > (next ? next.y + 3 : a.y - 14));
        return mapRow(header, row, a.y);
      });
      out.push({ title: title.s, records });
    });
  }
  return out;
}

function bankItems(items) {
  const out = [];
  for (const sec of bankSections(items)) {
    if (sec.title === '基金申購分配通知') {
      for (const r of sec.records) {
        const rate = parseNum(firstOf(r, '兌換匯率')) || 1;
        const amount = inTwd(moneyOf(firstOf(r, '申購金額')), rate);
        const fee = inTwd(moneyOf(firstOf(r, '申購手續費')), rate);
        out.push({
          kind: 'trade', category: FUND, action: BUY,
          code: firstOf(r, '基金代碼'), name: firstOf(r, '基金名稱'),
          // 記帳基準一律用申購日，不用分配日
          date: rocDate(firstOf(r, '申購日期')),
          style: /定期|小額/.test(firstOf(r, '投資型態')) ? '小額' : '單筆',
          qty: parseNum(firstOf(r, '購得單位數')),
          price: parseNum(firstOf(r, '申購價格')),
          rate, amount, fee, cash: amount + fee, note: '',
        });
      }
    }
    if (sec.title === '基金除息通知') {
      for (const r of sec.records) {
        const gross = parseNum(firstOf(r, '配息金額'));
        out.push({
          kind: 'dividend', category: FUND,
          code: firstOf(r, '基金代碼'), name: firstOf(r, '基金名稱'),
          exDate: rocDate(firstOf(r, '基準日期')),    // 基準日＝除息日
          payDate: rocDate(firstOf(r, '分配日期')),   // 分配日＝發放日
          units: parseNum(firstOf(r, '受益權單位數')),
          perUnit: parseNum(firstOf(r, '每單位分配金額')),
          rate: parseNum(firstOf(r, '匯率')) || 1,
          received: parseNum(firstOf(r, '給付淨額')) || gross,
          note: '',
        });
      }
    }
  }
  return out;
}

/* ---------- 台新證券：成交資料 ---------- */

/**
 * 主表格有價格、手續費、交易稅，但股票名稱被截斷又折成三行、沒有代號；
 * 下面的「今日成交資料彙總」有代號。兩張表的順序一樣，照順序配對。
 *
 * 賣出的交易稅照使用者一直以來的記法：併進手續費欄，備註寫「手續費○○+交易稅○○」。
 */
function brokerItems(items) {
  const out = [];
  const text = items.map((i) => i.s).join(' ');
  const d = /民國\s*(\d{2,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text);
  if (!d || !/成交資料/.test(text)) return out;
  const date = `${Number(d[1]) + 1911}-${pad2(d[2])}-${pad2(d[3])}`;

  for (const page of new Set(items.map((i) => i.page))) {
    const its = items.filter((i) => i.page === page);
    const kindHead = its.find((i) => i.s === '類別');
    if (!kindHead) continue;
    const stockHead = its.find((i) => i.s === '股票' && nearY(i.y, kindHead.y, 6));

    // 表頭是「類別」那一帶上下幾行。範圍要夠寬：有的月份「應收付金額」會折成
    // 「應收／付／金額」三行，上下各離「類別」十幾點
    const header = its.filter((i) => Math.abs(i.y - kindHead.y) <= 14 && i.x > kindHead.x + 5);
    // 每一列從「現買／現賣」開始
    const anchors = its
      .filter((i) => /[買賣]$/.test(i.s) && i.s.length <= 4 && Math.abs(i.x - kindHead.x) < 8 && i.y < kindHead.y)
      .sort((a, b) => b.y - a.y);

    const summary = its
      .map((i) => ({ i, m: /^([0-9A-Z]{4,6})\s*\((.+)\)$/.exec(i.s) }))
      .filter((x) => x.m)
      .sort((a, b) => b.i.y - a.i.y)
      .map((x) => ({ code: x.m[1], name: x.m[2].replace(/\s/g, '') }));

    // 主表格的股票名稱被截斷又折成上下兩三行（前半在上、後半在下），在「股票」欄那一帶接起來
    const nameOf = (a) => (stockHead ? its
      .filter((i) => i !== a && Math.abs(i.y - a.y) <= 9 && Math.abs(i.x - stockHead.x) <= 16 && !/^[\d,.\-]+$/.test(i.s))
      .sort((x, y) => y.y - x.y)
      .map((i) => i.s)
      .join('')
      .replace(/\s/g, '') : '');

    anchors.forEach((a, j) => {
      const r = mapRow(header, its.filter((i) => nearY(i.y, a.y, 2) && i.x > a.x + 5), a.y);

      // 主表格配彙總表：照名稱配，不照順序 —— 同一檔分好幾次成交時，
      // 主表格每次一列，彙總表卻只合併成一列，照順序配的話第二列就配不到代號
      const name = nameOf(a);
      const sum = (name && summary.find((x) => x.name === name || x.name.startsWith(name) || name.startsWith(x.name)))
        || (summary.length === anchors.length ? summary[j] : null)
        || (summary.length === 1 ? summary[0] : null);

      const isSell = /賣/.test(a.s);
      const amount = parseNum(firstOf(r, '價金'));
      const fee = parseNum(firstOf(r, '手續費'));
      const tax = parseNum(firstOf(r, '交易稅'));
      const net = Math.abs(parseNum(firstOf(r, '應收付') || firstOf(r, '付') || firstOf(r, '應收') || firstOf(r, '金額')));

      out.push({
        kind: 'trade', category: ETF, action: isSell ? SELL : BUY,
        code: sum ? sum.code : '', name: sum ? sum.name : name,
        date, style: '',
        qty: parseNum(firstOf(r, '數量')),
        price: parseNum(firstOf(r, '成交價')),
        rate: 1, amount,
        fee: fee + tax,
        cash: net || (isSell ? amount - fee - tax : amount + fee),
        note: tax ? `手續費${fee}+交易稅${tax}` : '',
      });
    });
  }
  return out;
}

/** 認得的單據都試一遍，各自只會對自己的格式有反應 */
function parseStatement(items) {
  return [...bankItems(items), ...brokerItems(items)]
    .filter((it) => it.code && (it.kind === 'dividend' ? it.received : it.qty));
}

/**
 * 對到 App 裡的標的、補上單據沒寫的東西、看看是不是已經記過了。
 * 每次畫清單都重算，存完一筆回來，那一筆就會自己變成「已經記過」。
 */
function resolveImport(item) {
  // 銀行印的是縮寫過的基金名，跟 App 裡自己取的名字對不上 —— 用代碼對
  const inst = live('instruments').find((i) => i.type === item.category && String(i.code || '').trim() === item.code);
  const out = { ...item, instrumentId: inst ? inst.id : '', displayName: inst ? inst.name : item.name };

  if (inst && item.kind === 'trade' && !item.style) {
    // ETF 的單據沒寫是定期定額還是自己下單 —— 沿用上次記這一檔時選的
    const last = live('trades')
      .filter((t) => t.instrumentId === inst.id && t.style)
      .sort((a, b) => sortKey(b.date).localeCompare(sortKey(a.date)))[0];
    out.style = last ? last.style : '單筆';
  }

  if (inst && item.kind === 'dividend') {
    // 除息通知沒寫是單筆還是定期定額那一邊的配息，用「當天持有幾單位」去對
    out.style = ['小額', '單筆'].find((st) => Math.abs(unitsHeldAt(inst.id, item.exDate, st) - item.units) < 0.01) || '';
  }

  out.done = !!inst && (item.kind === 'trade'
    ? live('trades').some((t) => t.instrumentId === inst.id && t.date === item.date
      && t.action === item.action && Math.abs(Number(t.quantity) - item.qty) < 1e-4)
    : live('dividends').some((d) => d.instrumentId === inst.id
      && (d.exDate === item.exDate || d.payDate === item.payDate)
      && Math.abs(Number(d.received) - item.received) < 1));
  return out;
}

/* ---------- 匯入面板 ---------- */

const importState = { name: '', bytes: null, items: [], status: '', needPassword: false, busy: false };

function openImportSheet() {
  renderImport();
  openSheet('import-sheet');
}

async function importFile(file) {
  Object.assign(importState, {
    name: file.name, bytes: new Uint8Array(await file.arrayBuffer()),
    items: [], status: '讀取中…', needPassword: false,
  });
  $('import-pw').value = '';
  openImportSheet();
  await readImport();
}

async function readImport(typed) {
  importState.busy = true;
  renderImport();
  try {
    const opened = await openPdf(importState.bytes, typed);
    if (!opened) {
      importState.needPassword = true;
      importState.status = typed ? '密碼不對，再試一次。' : '這份 PDF 有密碼。';
    } else {
      if (typed && $('import-remember').checked) rememberPdfPassword(typed);
      importState.needPassword = false;
      importState.items = parseStatement(await pdfItems(opened.doc));
      importState.status = importState.items.length
        ? ''
        : '這份 PDF 裡沒有認得的交易。目前認得：合作金庫的基金申購、除息通知，台新證券的成交資料。';
    }
  } catch (err) {
    importState.status = `讀不了這份 PDF：${err.message || err}`;
  }
  importState.busy = false;
  renderImport();
  if (importState.needPassword) $('import-pw').focus();
}

function importEntryHtml(it, i) {
  const isTrade = it.kind === 'trade';
  const tag = isTrade ? (it.action === SELL ? 'sell' : 'buy') : 'div';
  const tagText = isTrade ? (it.action === SELL ? '賣' : '買') : '息';

  const meta = isTrade
    ? [fmtDate(it.date), fmtQty(it.category, it.qty), it.price ? `@ ${fmtNum(it.price, 4)}` : '',
      it.style ? styleLabel(it.style, it.category) : ''].filter(Boolean).join(' · ')
    : [`除息 ${fmtDate(it.exDate)}`, `${fmtNum(it.units, 4)} 單位`,
      it.style ? styleLabel(it.style, it.category) : ''].filter(Boolean).join(' · ');

  const money = isTrade ? it.cash : it.received;
  const sign = isTrade && it.action !== SELL ? '−' : '+';

  let badge = '';
  if (it.done) badge = '<span class="entry__badge import__badge--done">已經記過</span>';
  else if (!it.instrumentId) badge = `<span class="entry__badge import__badge--warn">App 裡沒有 ${escapeHtml(it.code)}</span>`;
  else if (it.kind === 'dividend' && !it.style) badge = '<span class="entry__badge import__badge--warn">持有單位對不上</span>';

  return `
    <button class="entry import__item ${it.done ? 'is-done' : ''}" type="button" data-import="${i}">
      <span class="entry__tag entry__tag--${tag}">${tagText}</span>
      <span class="entry__body">
        <span class="entry__name">${escapeHtml(it.displayName || it.name)}${badge}</span>
        <span class="entry__meta">${escapeHtml(meta)}</span>
      </span>
      <span class="entry__amount ${sign === '+' ? 'entry__amount--in' : 'entry__amount--out'}">${sign}${fmtMoney(money).replace('−', '')}</span>
    </button>`;
}

function renderImport() {
  const items = importState.items.map(resolveImport);
  const fresh = items.filter((it) => !it.done).length;

  $('import-file-name').textContent = importState.name;
  $('import-password').hidden = !importState.needPassword;

  let status = importState.busy ? '讀取中…' : importState.status;
  if (!importState.busy && items.length) {
    status = fresh
      ? `讀到 ${items.length} 筆，${fresh} 筆還沒記${items.length - fresh ? `，${items.length - fresh} 筆已經記過` : ''}。`
      : `讀到 ${items.length} 筆，都已經記過了。`;
  }
  $('import-status').textContent = status;
  $('import-list').innerHTML = items.map(importEntryHtml).join('');
  $('import-hint').hidden = !fresh;
  $('btn-import-again').hidden = importState.busy || importState.needPassword;
}

function openImportItem(i) {
  const it = resolveImport(importState.items[i]);
  if (it.done) return toast('這筆已經記過了');

  state.returnToImport = true;
  const prefill = { ...it, fromImport: true, instrumentId: it.instrumentId };
  if (it.kind === 'trade') openTradeSheet({ category: it.category, action: it.action, prefill });
  else openDividendSheet({ category: it.category, prefill });
}

function applyTheme() {
  // 照片主題是自己一種底，不跟著系統的明暗走
  const PHOTO_THEMES = { haze: '#16241c', forest: '#1a2a22', pink: '#f7dcdc' };
  if (PHOTO_THEMES[state.theme]) {
    document.documentElement.dataset.theme = state.theme;
    $('theme-color').setAttribute('content', PHOTO_THEMES[state.theme]);
    return;
  }
  const dark = state.theme === 'dark'
    || (state.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  $('theme-color').setAttribute('content', dark ? '#1d1a16' : '#fbf7ee');
}

/* ==========================================================================
   事件
   ========================================================================== */

function bindEvents() {
  // ---- 分頁 ----
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      state.page = tab.dataset.page;
      window.scrollTo(0, 0);
      render();
    });
  }

  $('btn-settings').addEventListener('click', () => {
    state.page = state.page === 'settings' ? 'record' : 'settings';
    window.scrollTo(0, 0);
    render();
  });

  $('btn-privacy').addEventListener('click', () => {
    state.privacy = !state.privacy;
    try { localStorage.setItem(LS.privacy, state.privacy ? '1' : '0'); } catch (err) { /* 無妨 */ }
    render();
  });

  $('sync-chip').addEventListener('click', () => {
    if (!state.apiUrl) {
      state.page = 'settings';
      render();
      return;
    }
    sync({ silent: false });
  });

  // ---- 記錄頁 ----
  for (const btn of document.querySelectorAll('.picker__btn')) {
    btn.addEventListener('click', () => {
      state.category = state.category === btn.dataset.category ? null : btn.dataset.category;
      state.showAllRecent = false;   // 換了類別就收回去，不然清單長度會忽然暴增
      renderRecord();
    });
  }

  $('btn-recent-more').addEventListener('click', () => {
    state.showAllRecent = !state.showAllRecent;
    renderRecent();
    if (!state.showAllRecent) $('recent-title').scrollIntoView({ block: 'nearest' });
  });

  // 限定記錄頁那一組——「記一筆」面板裡也有 .action，不要被一起抓走
  for (const btn of document.querySelectorAll('#actions .action')) {
    btn.addEventListener('click', () => {
      const category = state.category;
      if (!category) return;
      const action = btn.dataset.action;

      if (action === 'buy') openTradeSheet({ category, action: BUY });
      if (action === 'sell') openTradeSheet({ category, action: SELL });
      if (action === 'dividend') openDividendSheet({ category });
      if (action === 'cash') openCashSheet({ category });
    });
  }

  // ---- 記一筆（右下角的加號 ＋ 標的明細裡的「＋ 記一筆」）----
  $('btn-fab').addEventListener('click', () => openQuickSheet());

  for (const btn of document.querySelectorAll('#quick-picker .picker__btn')) {
    btn.addEventListener('click', () => {
      state.quick.category = btn.dataset.quickCategory;
      for (const other of document.querySelectorAll('#quick-picker .picker__btn')) {
        other.classList.toggle('is-active', other === btn);
      }
      $('quick-actions').hidden = false;
      $('quick-actions-title').textContent = state.quick.category;
    });
  }

  for (const btn of document.querySelectorAll('#quick-actions .action')) {
    btn.addEventListener('click', () => {
      const { category, instrumentId } = state.quick;
      if (!category) return;
      const action = btn.dataset.quickAction;
      const prefill = instrumentId ? { instrumentId } : null;

      if (action === 'buy') openTradeSheet({ category, action: BUY, prefill });
      if (action === 'sell') openTradeSheet({ category, action: SELL, prefill });
      if (action === 'dividend') openDividendSheet({ category, prefill });
      if (action === 'cash') openCashSheet({ category });
    });
  }

  $('recent-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.entry');
    if (btn) editEntry(btn.dataset.entity, btn.dataset.id);
  });

  // 漏記提醒：點一下直接開配息表單，標的、型態、除息日都先填好
  $('missing-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.alert__item');
    if (!btn) return;
    const inst = instrumentById(btn.dataset.missingId);
    if (!inst) return;

    // 有官方公告的那期：除息日、發放日、每股、股數全部照公告填好
    const item = missingShown[Number(btn.dataset.missingIndex)];
    if (item && item.kind === 'official') return recordOfficialDividend(inst, item.row, item.position.style || '');

    openDividendSheet({
      category: inst.type,
      prefill: {
        instrumentId: inst.id,
        style: btn.dataset.missingStyle,
        exDate: btn.dataset.missingDate,
      },
    });
  });

  // ---- 報表頁 ----
  $('year-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('.yearbar__btn');
    if (!btn) return;
    state.reportYear = Number(btn.dataset.year);
    renderReport();
  });

  $('report-mode').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg__btn');
    if (!btn) return;
    state.reportSplit = btn.dataset.mode === 'split';
    try { localStorage.setItem(LS.reportSplit, state.reportSplit ? '1' : '0'); } catch (err) { /* 無妨 */ }
    renderReport();
  });

  // ---- 報表頁：投入佔比的浮出說明 ----
  // 滑鼠：指到就出現、移開就收。手機：點一下出現、點空白處收。鍵盤：Tab 到那一塊
  let piePointer = 'mouse';
  const pieTarget = (e) => e.target.closest('.pie [data-slice]');
  const sliceOf = (el) => {
    const svg = el.closest('.pie');
    return [Number(svg.dataset.index), Number(el.dataset.slice)];
  };
  $('rp-pie').addEventListener('pointerover', (e) => {
    const el = pieTarget(e);
    if (e.pointerType === 'mouse' && el) showPieTip(...sliceOf(el));
  });
  $('rp-pie').addEventListener('pointerout', (e) => {
    if (e.pointerType !== 'mouse' || !pieTarget(e)) return;
    if (!e.relatedTarget || !e.relatedTarget.closest('.pie [data-slice]')) hidePieTip();
  });
  document.addEventListener('pointerdown', (e) => { piePointer = e.pointerType; });
  document.addEventListener('click', (e) => {
    const el = pieTarget(e);
    if (!el) {
      if (!e.target.closest('#pie-tip')) hidePieTip();
      return;
    }
    if (piePointer === 'mouse') return;   // 滑鼠已經靠 hover 顯示了
    const [p, i] = sliceOf(el);
    const same = el.classList.contains('is-hot') || $('rp-pie').querySelector(`.pie[data-index="${p}"] [data-slice="${i}"].is-hot`);
    if (same) hidePieTip();
    else showPieTip(p, i);
  });
  // 只接鍵盤的焦點：手指點下去也會讓那塊拿到焦點，要是這裡也打開，
  // 緊接著的 click 會以為「點了已經打開的那塊」又把它關掉
  $('rp-pie').addEventListener('focusin', (e) => {
    const el = pieTarget(e);
    if (el && el.matches(':focus-visible')) showPieTip(...sliceOf(el));
  });
  $('rp-pie').addEventListener('focusout', (e) => {
    if (pieTarget(e)) hidePieTip();
  });

  // ---- 報表頁：顯示哪些區塊、怎麼排 ----
  $('btn-report-edit').addEventListener('click', openBlocksSheet);
  bindBlockDrag($('block-list'));
  $('block-list').addEventListener('change', (e) => {
    const box = e.target.closest('[data-block-toggle]');
    if (!box) return;
    const key = box.dataset.blockToggle;
    const hidden = state.reportBlocks.hidden.filter((k) => k !== key);
    if (!box.checked) hidden.push(key);
    // 不能全部關掉：整頁空白看起來像壞掉
    if (hidden.length >= REPORT_BLOCKS.length) {
      box.checked = true;
      return toast('至少要留一個區塊');
    }
    state.reportBlocks.hidden = hidden;
    saveReportBlocks();
  });
  $('btn-blocks-reset').addEventListener('click', () => {
    state.reportBlocks = normalizeReportBlocks(null);
    saveReportBlocks();
    renderBlockList();
    toast('已恢復預設');
  });

  // ---- 報表頁：ETF 配息行事曆 ----
  $('btn-divcal-refresh').addEventListener('click', () => refreshEtfDividends());
  $('divcal-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-divcal]');
    if (!btn) return;
    const entry = divCalShown[Number(btn.dataset.divcal)];
    if (entry) recordOfficialDividend(entry.inst, entry.row, entry.style);
  });

  // ---- 從對帳單 PDF 匯入 ----
  $('btn-import-pdf').addEventListener('click', () => $('import-file').click());
  $('btn-import-again').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';   // 清掉，同一個檔案再選一次也會觸發
    if (file) importFile(file);
  });
  $('import-password').addEventListener('submit', (e) => {
    e.preventDefault();
    const pw = $('import-pw').value;
    if (pw) readImport(pw);
  });
  $('import-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-import]');
    if (btn) openImportItem(Number(btn.dataset.import));
  });

  // ---- 持股頁 ----
  $('holdings-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-price-id]');
    if (btn) openPriceSheet(btn.dataset.priceId);
  });

  $('btn-closed-toggle').addEventListener('click', () => {
    state.showClosed = !state.showClosed;
    renderHoldings();
  });

  // 持股頁一顆、報表頁兩顆（投入與損益、投入佔比），背後是同一個開關，切哪一顆都跟著變
  for (const id of ['exclude-fee', 'rp-exclude-fee', 'pie-exclude-fee']) {
    $(id).addEventListener('change', (e) => {
      state.excludeFee = e.target.checked;
      try { localStorage.setItem(LS.excludeFee, state.excludeFee ? '1' : '0'); } catch (err) { /* 無妨 */ }
      render();
    });
  }

  // 點卡片展開／收合；展開後的「所有紀錄」才進明細面板
  for (const id of ['holdings-list', 'closed-list']) {
    $(id).addEventListener('click', (e) => {
      const link = e.target.closest('[data-detail-id]');
      if (link) return openDetailSheet(link.dataset.detailId);

      const toggle = e.target.closest('[data-toggle-id]');
      if (!toggle) return;
      const instrumentId = toggle.dataset.toggleId;
      if (state.expanded.has(instrumentId)) state.expanded.delete(instrumentId);
      else state.expanded.add(instrumentId);
      renderHoldings();
    });
  }

  // ---- 明細頁 ----
  $('ledger-range').addEventListener('click', (e) => {
    const btn = e.target.closest('.yearbar__btn');
    if (!btn) return;
    const L = state.ledger;

    // 第一次切到自訂，就從目前這段期間接手，不要跳回一段完全不同的範圍
    if (btn.dataset.range === 'custom' && (!L.from || !L.to)) {
      const current = ledgerRange();
      L.from = current.from;
      L.to = current.to;
    }
    L.range = btn.dataset.range;
    saveLedger();
    renderLedger();
  });

  for (const [id, key, attr] of [
    ['ledger-kinds', 'kinds', 'kind'],
    ['ledger-styles', 'styles', 'style'],
  ]) {
    $(id).addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;

      const list = state.ledger[key];
      const at = list.indexOf(chip.dataset[attr]);
      if (at >= 0) list.splice(at, 1);
      else list.push(chip.dataset[attr]);

      saveLedger();
      renderLedger();
    });
  }

  $('ledger-mode').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg__btn');
    if (!btn) return;
    state.ledger.split = btn.dataset.mode === 'split';
    saveLedger();
    renderLedger();
  });

  for (const id of ['ledger-from', 'ledger-to']) {
    $(id).addEventListener('change', () => {
      state.ledger.from = $('ledger-from').value;
      state.ledger.to = $('ledger-to').value;
      saveLedger();
      renderLedger();
    });
  }

  $('ledger-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.entry');
    if (btn) editEntry(btn.dataset.entity, btn.dataset.id);
  });

  // ---- 標的明細 ----
  $('btn-detail-add').addEventListener('click', () => {
    if (!state.detailId) return;
    rememberDetailPosition();   // 記完會自己回到這一檔的明細
    openQuickSheet(state.detailId);
  });

  $('detail-filter').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.detailFilter = chip.dataset.detail;
    renderDetail();
  });

  $('detail-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.entry');
    if (!btn) return;
    rememberDetailPosition();
    editEntry(btn.dataset.entity, btn.dataset.id);
  });

  $('btn-detail-edit').addEventListener('click', () => {
    const inst = instrumentById(state.detailId);
    if (!inst) return;
    rememberDetailPosition();
    openInstrumentSheet({ record: inst });
  });

  // ---- 顯示哪些資訊 ----
  $('btn-fields').addEventListener('click', openFieldsSheet);

  $('field-toggles').addEventListener('change', (e) => {
    const box = e.target.closest('input[data-field]');
    if (!box) return;
    const key = box.dataset.field;
    state.fields = box.checked
      ? [...state.fields, key]
      : state.fields.filter((k) => k !== key);
    saveFields();
  });

  $('btn-fields-reset').addEventListener('click', () => {
    state.fields = DEFAULT_FIELDS.slice();
    saveFields();
    renderFieldToggles();
    toast('已回到預設');
  });

  // ---- 底部面板共用 ----
  for (const sheet of document.querySelectorAll('.sheet')) bindSheetDrag(sheet);

  $('scrim').addEventListener('click', () => closeSheet());
  for (const btn of document.querySelectorAll('[data-close]')) {
    btn.addEventListener('click', () => closeSheet());
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openSheetId) closeSheet();
  });

  // 選項按鈕：點了就切換選中狀態。
  // 這裡是**單選**——同組只留一顆亮著，表單裡的型態、單位、主題都是這樣。
  // 明細頁的篩選是多選，各自管自己的亮燈，所以標了 chips--multi 讓這裡放行；
  // 沒放行的話，它會在多選那邊的處理器跑完之後把亮燈改回單選。
  for (const group of document.querySelectorAll('.chips:not(.chips--multi)')) {
    group.addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || !group.contains(chip)) return;
      for (const other of group.querySelectorAll('.chip')) other.classList.remove('is-active');
      chip.classList.add('is-active');

      if (group.id === 't-unit-chips') {
        state.draft.unit = chip.dataset.unit;
        recalcTrade();
      }
      if (group.id === 't-style-chips') {
        state.draft.style = chip.dataset.style;
        renderAmountQuick();   // 單筆和定期定額的常用金額不一樣
      }
      if (group.id === 'c-action-chips') updateCashActionHint();
      if (group.id === 'i-type-chips') syncCurrencyField();
      if (group.id === 'd-style-chips') {
        // 換了型態，持有單位要照那一邊重新帶入
        $('d-units').dataset.auto = '1';
        autofillUnits();
        updateDividendHints();
      }
      if (group.id === 'theme-chips') {
        state.theme = chip.dataset.themePref;
        localStorage.setItem(LS.theme, state.theme);
        applyTheme();
      }
    });
  }

  // ---- 交易表單 ----
  $('t-instrument').addEventListener('change', (e) => {
    if (e.target.value === '__new') {
      const category = state.draft.category;
      const action = state.draft.action;
      closeSheet(true);
      openInstrumentSheet({ type: category, returnTo: 'trade' });
      state.draft.action = action;
      return;
    }
    // 選了標的才知道是不是美元計價，欄位要跟著重排
    state.draft.usd = isUsd(instrumentById(e.target.value));
    layoutTradeFields(
      state.draft.category === ETF,
      state.draft.usd,
      state.draft.action === BUY
    );
    renderAmountQuick();   // 換了標的，常用金額跟著換
    recalcTrade();
  });

  $('t-rate').addEventListener('input', () => recalcTrade());

  $('t-amount-quick').addEventListener('click', (e) => {
    const btn = e.target.closest('.quick__btn');
    if (!btn) return;
    $('t-amount').value = fmtNum(Number(btn.dataset.amount), 2);
    recalcTrade('t-amount');
  });

  for (const id of ['t-qty', 't-price', 't-amount', 't-fee']) {
    $(id).addEventListener('input', () => recalcTrade(id === 't-price' || id === 't-fee' ? null : id));
  }
  $('t-cash').addEventListener('input', () => { $('t-cash').dataset.auto = '0'; });

  $('t-initial').addEventListener('change', syncTradeInitial);

  $('trade-form').addEventListener('submit', (e) => { e.preventDefault(); submitTrade(); });
  $('btn-trade-delete').addEventListener('click', () => deleteEditing('trades'));

  // ---- 配息表單 ----
  $('d-instrument').addEventListener('change', (e) => {
    if (e.target.value === '__new') {
      const category = state.draft.category;
      closeSheet(true);
      openInstrumentSheet({ type: category, returnTo: 'dividend' });
      return;
    }
    autofillUnits();
    updateDividendHints();
  });

  $('d-exdate').addEventListener('change', () => { autofillUnits(); updateDividendHints(); });
  for (const id of ['d-perunit', 'd-received']) {
    $(id).addEventListener('input', updateDividendHints);
  }
  $('d-units').addEventListener('input', () => {
    $('d-units').dataset.auto = '0';
    updateDividendHints();
  });

  $('dividend-form').addEventListener('submit', (e) => { e.preventDefault(); submitDividend(); });
  $('btn-dividend-delete').addEventListener('click', () => deleteEditing('dividends'));

  // ---- 資金表單 ----
  $('c-initial').addEventListener('change', () => syncInitialToggle('c-initial', 'c-date'));
  $('cash-form').addEventListener('submit', (e) => { e.preventDefault(); submitCash(); });
  $('btn-cash-delete').addEventListener('click', () => deleteEditing('cashflows'));

  // ---- 標的表單 ----
  $('instrument-form').addEventListener('submit', (e) => { e.preventDefault(); submitInstrument(); });
  $('btn-instrument-delete').addEventListener('click', () => {
    if (state.editing) deleteInstrument(state.editing.id);
  });

  // ---- 現價 ----
  $('price-form').addEventListener('submit', (e) => { e.preventDefault(); submitPrice(); });
  $('btn-fetch-price').addEventListener('click', fetchOnePrice);
  $('btn-refresh-prices').addEventListener('click', refreshEtfPrices);
  $('p-price').addEventListener('input', updatePricePreview);
  $('p-rate').addEventListener('input', updatePricePreview);

  // ---- 設定頁 ----
  $('btn-add-instrument').addEventListener('click', () => openInstrumentSheet({ type: ETF }));

  $('instrument-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-instrument-id]');
    if (!btn) return;
    const record = instrumentById(btn.dataset.instrumentId);
    if (record) openInstrumentSheet({ record });
  });

  $('btn-save-api').addEventListener('click', async () => {
    state.apiUrl = $('api-url').value.trim();
    state.secret = $('api-secret').value.trim();
    localStorage.setItem(LS.apiUrl, state.apiUrl);
    localStorage.setItem(LS.secret, state.secret);

    $('api-status').textContent = '測試中…';
    const ok = await sync({ silent: false });
    $('api-status').textContent = ok
      ? '連線成功，資料已同步'
      : (state.lastError ? `連線失敗：${state.lastError.message}` : '連線失敗');
  });

  $('btn-sync-now').addEventListener('click', () => sync({ silent: false }));
  $('btn-export-trades').addEventListener('click', exportTrades);
  $('btn-export-dividends').addEventListener('click', exportDividends);

  // 點版號那行：顯示畫面尺寸的偵測數據，排查「系統列蓋住畫面」時截圖用（偵測在 index.html）
  $('version-text').addEventListener('click', () => {
    const el = $('inset-diag');
    if (!el.hidden) { el.hidden = true; return; }
    const d = window.__insetDiag || {};
    const css = getComputedStyle(document.documentElement);
    const browser = (navigator.userAgent.match(/(SamsungBrowser|Chrome|Version)\/[\d.]+/) || [''])[0];
    el.textContent = [
      `視窗 ${innerWidth}×${innerHeight} · 螢幕 ${screen.width}×${screen.height}（可用 ${screen.availHeight}）· DPR ${devicePixelRatio}`,
      `系統回報留白 上 ${d.envT ?? '—'} 下 ${d.envB ?? '—'} · 自動補留白 ${d.covered ? '是' : '否'}`
        + `（上 ${css.getPropertyValue('--safe-t').trim()} 下 ${css.getPropertyValue('--safe-b').trim()}）`,
      `${browser} · ${matchMedia('(display-mode: standalone)').matches ? 'App 模式' : '瀏覽器分頁'}`,
    ].join('\n');
    el.hidden = false;
  });

  // ---- 系統 ----
  window.addEventListener('online', () => sync());
  window.addEventListener('offline', refreshSyncChip);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'auto') applyTheme();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync();
  });
}

/* ==========================================================================
   啟動
   ========================================================================== */

function init() {
  loadLocal();
  applyTheme();
  bindEvents();
  render();
  refreshSyncChip();

  if (state.apiUrl) sync();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').then((reg) => {
        // 主畫面開啟的 PWA 常常只是恢復前景、不會重新導覽，
        // 新版就一直等不到人去檢查。每次載入和每次回到前景都主動問一次。
        reg.update().catch(() => { /* 沒網路就算了 */ });
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) reg.update().catch(() => { /* 同上 */ });
        });

        // 有新版時講一聲，不然使用者會以為修好的東西還是壞的
        reg.addEventListener('updatefound', () => {
          const incoming = reg.installing;
          if (!incoming) return;
          incoming.addEventListener('statechange', () => {
            if (incoming.state === 'installed' && navigator.serviceWorker.controller) {
              toast('有新版本，重新整理就會更新');
            }
          });
        });
      }).catch(() => { /* 沒註冊成功也不影響使用 */ });

      // 新的 sw 接手之後自動重載一次，不然畫面還是舊程式畫出來的。
      // 用旗標擋住無限重載（Chrome 在某些情況會重複觸發）
      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading) return;
        reloading = true;
        window.location.reload();
      });
    });
  }
}

init();
