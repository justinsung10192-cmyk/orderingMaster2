// 動作：每日菜單網路爬蟲（雄中合作社午餐便當菜單）
// 流程：抓取 index.aspx 列出廠商 → 下載指定廠商 PDF → 送 AI 辨識成每日菜單 entries。
import { appError, num } from '../_lib/util.js';
import { recognizeMonthlyMenuPdf } from './ai.js';

const LIST_URL = 'https://webap1.kshs.kh.edu.tw/kshssso/publicWebAP/lunchList/index.aspx';
const DOWNLOAD_BASE = 'https://webap1.kshs.kh.edu.tw/kshssso/publicWebAP/lunchList/lunchDataListDownload.aspx';

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtml(text) {
  return String(text || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
}

function parseSelectedMonth(html) {
  const yearMatch = html.match(/ddlYearList[^>]*>([\s\S]*?)<\/select>/);
  const monthMatch = html.match(/ddlMonthList[^>]*>([\s\S]*?)<\/select>/);
  const year = yearMatch ? (yearMatch[1].match(/<option[^>]*selected[^>]*value="(\d+)"/i) || [])[1] || '' : '';
  const month = monthMatch ? (monthMatch[1].match(/<option[^>]*selected[^>]*value="(\d+)"/i) || [])[1] || '' : '';
  if (year && month) return `${year}-${String(Number(month)).padStart(2, '0')}`;
  return '';
}

function parseVendors(html) {
  const vendors = [];
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)];
  for (const row of rows) {
    const tds = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (tds.length < 6) continue;
    const vendor = decodeHtml(tds[4].replace(/<[^>]+>/g, ''));
    const dlKey = (tds[5].match(/DLKey=(\d+)/) || [])[1] || '';
    if (vendor && dlKey) vendors.push({ vendor, dlKey });
  }
  return vendors;
}

async function loadIndex() {
  let res;
  try {
    res = await fetchWithTimeout(LIST_URL, { redirect: 'follow' });
  } catch (_) {
    throw appError('CRAWL_FAILED', '無法連線到學校菜單網站，請稍後再試。');
  }
  if (!res.ok) throw appError('CRAWL_FAILED', `學校菜單網站回應錯誤（${res.status}）。`);
  const html = await res.text();
  const vendors = parseVendors(html);
  if (!vendors.length) throw appError('CRAWL_FAILED', '找不到任何廠商菜單資料，網站格式可能已變更。');
  return { vendors, month: parseSelectedMonth(html) };
}

function findVendor(vendors, target) {
  const want = String(target || '').trim().replace(/\s+/g, '');
  if (!want) return vendors[0];
  const exact = vendors.find((v) => v.vendor.replace(/\s+/g, '') === want);
  if (exact) return exact;
  return vendors.find((v) => v.vendor.replace(/\s+/g, '').includes(want) || want.includes(v.vendor.replace(/\s+/g, '')));
}

async function downloadPdf(dlKey) {
  const url = `${DOWNLOAD_BASE}?DLKey=${encodeURIComponent(dlKey)}&inline=1`;
  let res;
  try {
    res = await fetchWithTimeout(url, { redirect: 'follow' }, 30000);
  } catch (_) {
    throw appError('CRAWL_FAILED', '下載菜單 PDF 失敗，請稍後再試。');
  }
  if (!res.ok) throw appError('CRAWL_FAILED', `下載菜單失敗（${res.status}）。`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) throw appError('CRAWL_FAILED', '下載的菜單檔案為空。');
  return buffer.toString('base64');
}

export const actions = {
  // 列出學校菜單網站目前月份的廠商清單
  async lunchCrawlVendors(_data, _ctx) {
    const { vendors, month } = await loadIndex();
    return { vendors, month };
  },

  // 抓取指定廠商（預設「正園」）的每日菜單並 AI 辨識；價格為 0 的品項套用預設價（預設 65 元）
  async lunchCrawlMenu(data, ctx) {
    const { vendors, month } = await loadIndex();
    const vendor = findVendor(vendors, data.vendor);
    if (!vendor) throw appError('NOT_FOUND', '找不到指定廠商，請確認名稱（例如：正園）。');
    const defaultPrice = data.defaultPrice !== undefined ? num(data.defaultPrice) : 65;
    if (defaultPrice < 0 || defaultPrice > 100000) throw appError('INVALID_INPUT', '預設價格不正確。');

    const pdfBase64 = await downloadPdf(vendor.dlKey);
    const monthLabel = /^\d{4}-\d{2}$/.test(data.month) ? String(data.month) : (month || '');
    if (!monthLabel) throw appError('INVALID_INPUT', '無法判斷菜單月份。');

    const entries = await recognizeMonthlyMenuPdf(pdfBase64, monthLabel, ctx.classId);
    // 未辨識到價格的品項套用預設價
    for (const entry of entries) {
      for (const item of entry.items) {
        if (!item.price || num(item.price) <= 0) item.price = defaultPrice;
      }
    }
    return { vendors, vendor: vendor.vendor, month: monthLabel, entries };
  },
};
