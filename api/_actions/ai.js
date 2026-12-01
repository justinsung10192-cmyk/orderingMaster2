// 動作：AI 智慧菜單辨識（Google Gemini / OpenAI 多模態）
// 兩種模式：
//   1) 店家菜單：單一店家的品項與價格（aiRecognizeMenu）
//   2) 每月菜單：學校內訂菜單，每天日期＋店家＋品項（aiRecognizeMonthlyMenu，每月更新）
import { appError, num, round2 } from '../_lib/util.js';
import { getAppSetting } from '../_lib/db.js';

const PROMPT = `你是菜單文字辨識助手。請辨識這張菜單照片上的「所有」品項（一個都不能漏、不能省略），並標出每個品項的價格、類型與選項。
規則：
1. 只輸出一個 JSON 陣列，不要有任何其他文字、Markdown 或註解。
2. 每個品項是一個物件，格式為：
   {"name":"品項名稱","type":"飲料"或"餐點","price":數字,"required":[{"group":"群組名","options":[{"name":"選項","price":加價}]}],"optional":[{"name":"選項","price":加價}]}
3. type：飲料類（茶、咖啡、果汁、豆漿、汽水、冰沙等）填「飲料」，其他（飯、麵、便當、小吃、點心等）填「餐點」。
4. price 是該品項的「基準價」（新台幣元；有大小份時填最小份的價格）。無法辨識價格時填 0。
5. required 是「必選」選項群組（每個群組只能擇一）：
   - 飲料：甜度、冰量、大小杯（若店家有分大/中/小杯）為必選；加料（珍珠、椰果、布丁等）是可選。
   - 餐點：飯/麵選擇、大小（若店家分大小份）為必選；加飯、加辣、加蛋等是可選。
   - 若菜單把「便當(大)」「便當(小)」分開列，請整併成一個「便當」，把大小放進 required 的「大小」群組。
6. optional 是「可選」的加價或加料（可多選），例如加飯、加辣、加滷蛋、加珍珠、加椰果；price 是加價金額（不加價填 0）。
7. 沒有選項時，required 與 optional 都填空陣列 []。
8. 每個品項的選項都是獨立、互不共用的（不要跨品項共用選項）。
9. 忽略照片中的標語、電話、地址等非菜單內容。
10. 若完全沒有辨識到任何品項，輸出空陣列 []。`;

function monthlyPrompt(month) {
  const [year, mon] = month.split('-');
  return `你是學校「每月菜單」文字辨識助手。請辨識這份菜單，找出「每一天」（或星期一到五）提供的餐點與價格。這份菜單的年份月份是 ${year} 年 ${Number(mon)} 月，所有日期都以此為準。
規則：
1. 只輸出一個 JSON 陣列，不要有任何其他文字、Markdown 或註解。
2. 每一天是一個物件，格式為：
   {"date":"YYYY-MM-DD","items":[{"name":"便當種類","price":數字,"dish":"當天菜色"}]}
3. date 的年份一定是 ${year} 年。若菜單只有「星期」而無日期（如「星期一 香酥雞排」），表示每週都一樣，請把 ${year} 年 ${Number(mon)} 月的每個該星期都展開成具體日期。
4. 若菜單是「日期區間」（如 8/31-9/4），請把區間內每個上學日都展開成具體日期（年份 ${year}）。
5. name 是「便當種類」的固定名稱（如「1號便當」「2號便當」「A餐」「B餐」「100元套餐」），不含每天變動的主菜。
6. dish 是「當天菜色」（主菜名稱，如「池上」「香酥雞腿」「排骨」），每天不同就每天列出；沒有主菜資訊時填空字串 ""。
7. price 必須是數字（新台幣元），無法辨識時填 0。
8. 放假/節日（如中秋節、教師節）那天不要產生 items；若完全沒有辨識到資料，輸出空陣列 []。`;
}

function calendarPrompt(month) {
  const [year, mon] = month.split('-');
  return `你是班級行事曆辨識助手。請辨識這張行事曆/通知圖片中的「事件」。這份資料的年份月份是 ${year} 年 ${Number(mon)} 月，所有日期都以此為準。
規則：
1. 只輸出一個 JSON 陣列，不要有任何其他文字、Markdown 或註解。
2. 每個事件是一個物件，格式為：
   {"date":"YYYY-MM-DD","title":"事件名稱","category":"考試|作業|活動|其他","description":"補充說明（沒有則空字串）"}
3. category 判斷：段考/期中/期末/模擬考/小考/測驗 →「考試」；作業/報告/習題/繳交/作文 →「作業」；比賽/出遊/集會/演講/園遊會/運動會/講座 →「活動」；其餘 →「其他」。
4. date 的年份一定是 ${year} 年。若只有日期（如 9/15）請補齊年份；若只有星期，請推算出 ${year} 年 ${Number(mon)} 月的具體日期。
5. title 簡潔扼要。沒有辨識到任何事件時輸出空陣列 []。`;
}

function coerceCalendarDate(raw, year, mon) {
  const s = String(raw || '').trim();
  const full = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (full) {
    const m = Number(full[2]); const d = Number(full[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return `${full[1]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return null;
  }
  const md = s.match(/^(\d{1,2})\s*[/\-月]\s*(\d{1,2})\s*日?$/);
  if (md) {
    const m = Number(md[1]); const d = Number(md[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return null;
  }
  if (/^\d{1,2}$/.test(s)) {
    const d = Number(s);
    if (d >= 1 && d <= 31) return `${year}-${String(Number(mon)).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return null;
  }
  return null;
}

function normalizeCalendar(parsed, year, mon) {
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.events) ? parsed.events : []);
  return list
    .map((event) => ({
      date: coerceCalendarDate(event?.date, year, mon) || '',
      title: String(event?.title || '').trim(),
      category: ['考試', '作業', '活動', '其他'].includes(event?.category) ? event?.category : '其他',
      description: String(event?.description || '').trim(),
    }))
    .filter((event) => event.date && event.title)
    .slice(0, 100);
}

// 選項正規化：支援新格式（required 群組 + optional）與舊格式（options 扁平陣列）
// 一律輸出扁平陣列 [{name, price, required, group}]；required=true 表示必選（同 group 內擇一）
function normalizeItemOptions(item) {
  const out = [];
  // 必選群組
  const required = Array.isArray(item?.required) ? item.required : [];
  for (const g of required) {
    const group = String(g?.group || '').trim() || '必選';
    const opts = Array.isArray(g?.options) ? g.options : [];
    for (const o of opts) {
      const name = String(o?.name || '').trim();
      if (!name) continue;
      out.push({ name, price: num(o?.price), required: true, group });
    }
  }
  // 可選
  const optional = Array.isArray(item?.optional) ? item.optional : [];
  for (const o of optional) {
    const name = String(o?.name || '').trim();
    if (!name) continue;
    out.push({ name, price: num(o?.price), required: false, group: '' });
  }
  // 舊格式 options（字串或物件陣列）
  const legacy = Array.isArray(item?.options) ? item.options : [];
  for (const o of legacy) {
    if (typeof o === 'string') {
      const name = o.trim();
      if (name) out.push({ name, price: 0, required: false, group: '' });
      continue;
    }
    const name = String(o?.name || '').trim();
    if (!name) continue;
    out.push({ name, price: num(o?.price), required: Boolean(o?.required), group: String(o?.group || '') });
  }
  return out.slice(0, 30);
}

function normalizeItems(parsed) {
  const list = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.menu) ? parsed.menu : (Array.isArray(parsed?.dishes) ? parsed.dishes : [])));
  return list
    .map((item) => ({
      name: String(item?.name || '').trim(),
      type: String(item?.type || '').trim(),
      price: num(item?.price),
      options: normalizeItemOptions(item),
    }))
    .filter((item) => item.name)
    .slice(0, 150);
}

// 大小變體偵測：'便當(大)'、'便當（小）'、'便當大'、'炒飯 加大' 等
const SIZE_RE = /^(.+?)[\s]*[（(]?\s*(特大|加大|大份|中份|小份|大杯|中杯|小杯|大碗|中碗|小碗|大|中|小)\s*[）)]?$/;

function parseSizeVariant(name) {
  const match = SIZE_RE.exec(name);
  if (!match || !match[1].trim()) return null;
  return { base: match[1].trim(), size: match[2] };
}

// 將「便當(大)」「便當(小)」等大小變體整併為單一品項；大小選項為必選（群組「大小」）
function mergeSizeVariants(items) {
  const groups = new Map(); // base name -> [{ item, size }]
  const standalone = [];
  for (const item of items) {
    const parsed = parseSizeVariant(item.name);
    if (!parsed) { standalone.push(item); continue; }
    if (!groups.has(parsed.base)) groups.set(parsed.base, []);
    groups.get(parsed.base).push({ item, size: parsed.size });
  }
  const out = [...standalone];
  for (const [base, entries] of groups) {
    if (entries.length < 2) {
      out.push(...entries.map((entry) => entry.item));
      continue;
    }
    // 基準價 = 最便宜的變體（通常為小份）；大份的價差作為選項加價
    const basePrice = Math.min(...entries.map((entry) => num(entry.item.price)));
    const sizeOptions = entries
      .slice()
      .sort((a, b) => num(a.item.price) - num(b.item.price))
      .map((entry) => ({ name: entry.size, price: round2(num(entry.item.price) - basePrice), required: true, group: '大小' }));
    // 合併各變體各自的選項（去重；保留其 required/group）
    const extra = [];
    const seen = new Set();
    for (const entry of entries) {
      for (const option of (entry.item.options || [])) {
        const name = typeof option === 'string' ? option : String(option?.name || '').trim();
        const price = typeof option === 'string' ? 0 : num(option?.price);
        const required = typeof option !== 'string' && Boolean(option?.required);
        const group = typeof option !== 'string' ? String(option?.group || '') : '';
        if (!name) continue;
        const key = `${name}:${price}:${required}:${group}`;
        if (seen.has(key)) continue;
        seen.add(key);
        extra.push({ name, price, required, group });
      }
    }
    out.push({ name: base, price: basePrice, type: entries[0].item.type || '', options: [...sizeOptions, ...extra] });
  }
  return out;
}

// 飲料關鍵字（判斷品項是否為飲料；AI 已標 type 時以 type 為準）
const DRINK_KEYWORDS = [
  '奶茶', '紅茶', '綠茶', '烏龍', '青茶', '清茶', '冬瓜茶', '檸檬茶', '柚子茶', '多多綠',
  '咖啡', '拿鐵', '美式', '卡布', '濃縮',
  '果汁', '柳橙汁', '檸檬汁', '蘋果汁', '葡萄汁',
  '豆漿', '米漿', '豆奶',
  '可樂', '汽水', '沙士', '氣泡', '蘇打',
  '珍奶', '波霸', '珍珠',
  '多多', '養樂多', '優格', '優酪乳', '可爾必思',
  '冰沙', '奶昔', '思樂冰',
  '鮮奶', '牛奶', '可可', '巧克力',
  '紅豆湯', '綠豆湯', '薏仁', '仙草', '愛玉', '冬瓜', '青草',
];
const SWEETNESS = ['無糖', '1分', '3分', '5分', '7分', '全糖'];
const ICE = ['常溫', '去冰', '微冰', '少冰', '正常冰'];
const RICE_NOODLE = ['飯', '白飯', '麵', '湯麵', '乾麵', '拉麵', '冬粉', '米粉', '板條', '河粉'];
const SIZE_NAMES = ['大', '中', '小', '大份', '中份', '小份', '大杯', '中杯', '小杯', '大碗', '中碗', '小碗'];

function looksLikeDrink(name) {
  return DRINK_KEYWORDS.some((keyword) => name.includes(keyword));
}

function hasRequiredGroup(options, group) {
  return options.some((option) => option.required && option.group === group);
}

// 智慧選項：依品項類型套用預設選項與必選規則
// 飲料：甜度、冰量固定清單必選；加料（AI 辨識）可選；大小杯（若店家分）必選
// 餐點：飯/麵、大小必選；加飯/加辣等可選
function applySmartOptions(items) {
  return items.map((item) => {
    const options = (item.options || []).map((option) => ({ ...option }));
    const isDrink = item.type === '飲料' || (item.type !== '餐點' && looksLikeDrink(item.name));

    if (isDrink) {
      if (!hasRequiredGroup(options, '甜度')) {
        for (const name of SWEETNESS) options.push({ name, price: 0, required: true, group: '甜度' });
      }
      if (!hasRequiredGroup(options, '冰量')) {
        for (const name of ICE) options.push({ name, price: 0, required: true, group: '冰量' });
      }
    }

    // 飯/麵選擇 → 必選「主餐」群組
    const riceNoodle = options.filter((option) => RICE_NOODLE.includes(option.name) && !option.required);
    if (riceNoodle.length >= 1 && !hasRequiredGroup(options, '主餐')) {
      riceNoodle.forEach((option) => { option.required = true; option.group = '主餐'; });
    }

    // 大小選項（大小份、大小杯）→ 必選「大小」群組
    const sizeOptions = options.filter((option) => SIZE_NAMES.includes(option.name) && !option.required);
    if (sizeOptions.length >= 1 && !hasRequiredGroup(options, '大小')) {
      sizeOptions.forEach((option) => { option.required = true; option.group = '大小'; });
    }

    return { ...item, options };
  });
}

function normalizeMonthly(parsed) {
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.days) ? parsed.days : (Array.isArray(parsed?.entries) ? parsed.entries : []));
  return list
    .map((entry) => ({
      date: String(entry?.date || '').trim(),
      items: (Array.isArray(entry?.items) ? entry.items : [])
        .map((item) => ({
          name: String(item?.name || '').trim(),
          price: num(item?.price),
          dish: String(item?.dish || '').trim(),
        }))
        .filter((item) => item.name)
        .slice(0, 50),
    }))
    .filter((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.date) && entry.items.length)
    .slice(0, 200);
}

// 將模型回傳文字（可能夾雜 Markdown code fence 或前後雜訊）穩健解析為 JSON
function extractJson(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json|JSON)?\s*/g, '').replace(/\s*```$/g, '');
  try { return JSON.parse(t); } catch (_) { /* 繼續嘗試擷取子字串 */ }
  const match = t.match(/[\[{][\s\S]*[\]}]/);
  if (match) {
    try { return JSON.parse(match[0]); } catch (_) { /* 最後才拋錯 */ }
  }
  throw new Error('AI 回傳內容無法解析為 JSON');
}

function geminiError(status, message) {
  const m = String(message || '').trim();
  if (status === 401 || status === 403) return 'GEMINI_API_KEY 無效或無權限，請檢查金鑰是否正確。';
  if (status === 404) return `找不到模型（${m || '404'}），請檢查 GEMINI_MODEL 設定。`;
  if (status === 429) return 'Gemini API 配額已用盡或請求過於頻繁（429），請稍後再試或檢查方案與帳單。';
  if (status === 503 || status >= 500) return 'Gemini API 暫時過載，請稍後再試。';
  return `Gemini API 錯誤 (${status})：${m}`;
}

// 預設模型備援鏈：穩定版優先（gemini-3.6/3.5 實測穩定；3.8/3.7 最新但常回 503 過載）
const GEMINI_MODEL_CHAIN = ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.7-flash'];

// 讀取 AI 辨識設定（管理員可於後台設定，覆蓋環境變數；未設定則用 env 備援）
async function getAiConfig(classId) {
  const provider = (await getAppSetting(classId, 'ai_provider', 'auto')) || 'auto';
  const geminiKey = (await getAppSetting(classId, 'ai_gemini_key', '')) || process.env.GEMINI_API_KEY || '';
  const openaiKey = (await getAppSetting(classId, 'ai_openai_key', '')) || process.env.OPENAI_API_KEY || '';
  const geminiModel = (await getAppSetting(classId, 'ai_gemini_model', '')) || process.env.GEMINI_MODEL || '';
  const openaiModel = (await getAppSetting(classId, 'ai_openai_model', '')) || 'gpt-4o-mini';
  return { provider, geminiKey, openaiKey, geminiModel, openaiModel };
}

function geminiModels(customModel) {
  const custom = String(customModel || '').trim();
  if (!custom) return GEMINI_MODEL_CHAIN;
  return [custom, ...GEMINI_MODEL_CHAIN.filter((model) => model !== custom)];
}

async function geminiParse(imageBase64, mimeType, prompt, apiKey, model) {
  const models = geminiModels(model);
  let lastError = '';

  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: imageBase64 } }] }],
      generationConfig: { response_mime_type: 'application/json' },
    };
    // 過載(503)/限流(429)/5xx 為暫時性錯誤：每個模型最多重試 2 次（退避），再換下一個模型
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const json = await res.json();
        const text = json?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') || '';
        return extractJson(text);
      }
      let message = '';
      try { const errJson = await res.json(); message = errJson?.error?.message || ''; } catch (_) { /* 忽略 */ }
      // 金鑰錯誤：換模型也沒用，直接拋出
      if (res.status === 401 || res.status === 403) {
        throw new Error(geminiError(res.status, message));
      }
      if ((res.status === 429 || res.status === 503 || res.status >= 500) && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      lastError = geminiError(res.status, message);
      break;
    }
  }
  throw new Error(lastError || 'Gemini API 暫時無法使用，請稍後再試。');
}

async function openaiParse(imageBase64, mimeType, prompt, apiKey, model) {
  const url = 'https://api.openai.com/v1/chat/completions';
  const body = {
    model: model || 'gpt-4o-mini',
    messages: [
      { role: 'system', content: '你只輸出合法的 JSON，不輸出任何其他內容。' },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
        ],
      },
    ],
    response_format: { type: 'json_object' },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`OpenAI API 錯誤 (${res.status})`);
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content || '';
  return extractJson(text);
}

function validateImage(data) {
  const imageBase64 = String(data.imageBase64 || '').replace(/^data:[^;]+;base64,/, '');
  const mimeType = String(data.mimeType || 'image/jpeg');
  if (!imageBase64) throw appError('INVALID_INPUT', '請先上傳菜單照片或 PDF。');
  if (imageBase64.length > 8 * 1024 * 1024) throw appError('INVALID_INPUT', '檔案過大，請縮小後再試。');
  return { imageBase64, mimeType };
}

async function recognize(imageBase64, mimeType, prompt, normalizer, classId) {
  const cfg = await getAiConfig(classId || '');
  const providerChoice = cfg.provider === 'gemini' ? 'gemini' : cfg.provider === 'openai' ? 'openai' : 'auto';
  const useGemini = providerChoice === 'auto' ? Boolean(cfg.geminiKey) : providerChoice === 'gemini';
  const useOpenAI = providerChoice === 'auto' ? Boolean(cfg.openaiKey) : providerChoice === 'openai';
  if (!useGemini && !useOpenAI) {
    throw appError('NO_AI_KEY', '尚未設定 AI 辨識金鑰。請在「管理 → 設定 → AI 辨識設定」填寫 Gemini 或 OpenAI 金鑰，或設定環境變數 GEMINI_API_KEY / OPENAI_API_KEY。');
  }

  let parsed;
  let provider = '';
  if (useGemini) {
    try {
      parsed = await geminiParse(imageBase64, mimeType, prompt, cfg.geminiKey, cfg.geminiModel);
      provider = 'gemini';
    } catch (error) {
      if (!useOpenAI) throw appError('AI_FAILED', `菜單辨識失敗：${error.message}。請檢查 GEMINI_API_KEY 是否有效（或用 GEMINI_MODEL 指定模型），或設定 OPENAI_API_KEY 作為備援。`);
    }
  }
  if (!parsed && useOpenAI) {
    parsed = await openaiParse(imageBase64, mimeType, prompt, cfg.openaiKey, cfg.openaiModel);
    provider = 'openai';
  }
  return { provider, result: normalizer(parsed || []) };
}

// 供每日菜單爬蟲/其他模組複用：把 PDF base64 送 AI 辨識成 [{date, items:[{name,price,dish}]}]
export async function recognizeMonthlyMenuPdf(pdfBase64, month, classId) {
  const { result } = await recognize(pdfBase64, 'application/pdf', monthlyPrompt(month), normalizeMonthly, classId);
  return result;
}

export const actions = {
  async aiRecognizeMenu(data, ctx) {
    const { imageBase64, mimeType } = validateImage(data);
    const { provider, result } = await recognize(imageBase64, mimeType, PROMPT, normalizeItems, ctx.classId);
    return { provider, items: applySmartOptions(mergeSizeVariants(result)) };
  },

  async aiRecognizeMonthlyMenu(data, ctx) {
    const { imageBase64, mimeType } = validateImage(data);
    const month = String(data.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw appError('INVALID_INPUT', '請選擇菜單月份。');
    const { provider, result } = await recognize(imageBase64, mimeType, monthlyPrompt(month), normalizeMonthly, ctx.classId);
    return { provider, entries: result };
  },

  // 行事曆 AI 辨識：從照片/通知中辨識事件（日期、名稱、類別）
  async calendarAiRecognize(data, ctx) {
    const { imageBase64, mimeType } = validateImage(data);
    const month = String(data.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw appError('INVALID_INPUT', '請選擇月份。');
    const [year, mon] = month.split('-');
    const normalizer = (parsed) => normalizeCalendar(parsed, year, mon);
    const { provider, result } = await recognize(imageBase64, mimeType, calendarPrompt(month), normalizer, ctx.classId);
    return { provider, events: result };
  },
};
