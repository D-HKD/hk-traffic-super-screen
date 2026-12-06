// 由九巴公開站點資料，為 worker 已有的 1015 個屯元天巴士站補上座標，
// 產生前端搜尋用嘅靜態索引 `src/data/stops.json`。
//
// 為何要另做一份：Worker 的 /api/bus/stops 只有 [id, name, area]，
// 冇座標就無辦法「輸入地區／街名 → 搵附近巴士站」。搜尋索引只保留
// 顯示所需的欄位，並在 build 時 lazy-load，唔會拖慢首頁。
//
// 用法：node tools/build-stop-index.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { BUS_STOPS } from '../worker/src/busstops.js';

const KMB_STOP_URL = 'https://data.etabus.gov.hk/v1/transport/kmb/stop';
const OUT = new URL('../src/data/stops.json', import.meta.url);

const response = await fetch(KMB_STOP_URL, { headers: { accept: 'application/json' } });
if (!response.ok) {
  console.error(`下載九巴站點失敗：HTTP ${response.status}`);
  process.exit(1);
}
const payload = await response.json();
if (!Array.isArray(payload?.data)) {
  console.error('九巴回應格式不符：缺少 data 陣列');
  process.exit(1);
}

const byId = new Map(payload.data.map((stop) => [stop.stop, stop]));
const rows = [];
const missing = [];
const badCoords = [];

for (const [id, name, area] of BUS_STOPS) {
  const stop = byId.get(id);
  if (!stop) {
    missing.push(id);
    continue;
  }
  const lat = Number(stop.lat);
  const lon = Number(stop.long);
  // 香港範圍（屯元天只會更窄）；超出範圍代表資料格式有變，寧願失敗都唔寫錯座標。
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 22.2 || lat > 22.6 || lon < 113.8 || lon > 114.2) {
    badCoords.push(`${id} ${name}`);
    continue;
  }
  rows.push([id, name, area, Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
}

// 九巴偶爾會喺站點清單移除舊站（但 ETA 端點仍有殘留紀錄），呢啲站冇座標，
// 寧願搜尋唔到，都唔好亂估位置。數目寫入檔案，方便日後核對。
if (missing.length > 0) {
  console.warn(`注意：${missing.length} 個站已不在九巴站點清單（搜尋會略過）：${missing.join(', ')}`);
}
if (badCoords.length > 0) {
  console.error(`有 ${badCoords.length} 個站座標不合理：`, badCoords.slice(0, 10).join(', '));
  process.exit(1);
}

const generated = new Date().toISOString().slice(0, 10);
mkdirSync(new URL('../src/data/', import.meta.url), { recursive: true });
writeFileSync(OUT, `${JSON.stringify({ generated, source: 'data.etabus.gov.hk/v1/transport/kmb/stop', skipped: missing, stops: rows })}\n`, 'utf8');

const areas = rows.reduce((acc, [, , area]) => {
  acc[area] = (acc[area] ?? 0) + 1;
  return acc;
}, {});
console.log(`寫入 ${rows.length} 個巴士站（${Object.entries(areas).map(([k, v]) => `${k} ${v}`).join('、')}）`);
console.log(`輸出：${OUT.pathname}`);
