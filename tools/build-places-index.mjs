// 建立「地區／街道 → 座標」索引，令搜尋列可以用街名（例如「青山公路」）搵附近交通。
//
// 資料來源：OpenStreetMap Nominatim（ODbL）。只喺 build 時抓一次，唔會喺瀏覽器
// 呼叫 Nominatim（避免觸犯使用政策）。每條街/地區最多保留 3 個代表點，
// 搜尋時揀最接近用戶（或預設點）嘅一個，所以「青山公路」喺屯門定元朗都用得。
//
// 用法：node tools/build-places-index.mjs
import { mkdirSync, writeFileSync } from 'node:fs';

const ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const UA = 'hk-traffic-super-screen-search/1.0 (static build; OSM ODbL)';
const OUT = new URL('../src/data/places.json', import.meta.url);
const VIEWBOX = '113.86,22.32,114.06,22.50'; // left,top,right,bottom（屯元天）

const STREETS = [
  '青山公路', '屯門公路', '元朗公路', '大欖隧道', '青朗公路', '新田公路',
  '錦田公路', '錦田繞道', '大棠路', '朗天路', '天華路', '天瑞路', '天耀路',
  '天恩路', '天城路', '天祥路', '屏廈路', '洪天路', '田廈路', '十八鄉路',
  '教育路', '安寧路', '屯門鄉事會路', '海皇路', '湖山路', '湖景路',
  '石排頭路', '大興街', '震寰路', '青雲路', '鳴琴路', '田景路', '良運街',
  '龍門路', '龍鼓灘路', '掃管笏路', '大棠山道', '元朗大馬路',
];

/**
 * 一條長街在 OSM 會拆成多段（青山公路橫跨屯門、藍地、洪水橋、屏山、元朗），
 * 單一搜尋只會回最熱門嘅一段。分段查詢再合併，令屯門同元朗都有代表點。
 */
const STREET_ALIASES = {
  青山公路: ['青山公路－屯門段', '青山公路－藍地段', '青山公路－洪水橋段', '青山公路－屏山段', '青山公路－元朗段'],
};

const AREAS = [
  '流浮山', '龍鼓灘', '大棠', '廈村', '小欖',
  '屯門市中心', '元朗市中心', '天水圍北', '天水圍南',
];

/** 個別名稱 Nominatim 會抓到唔同地方，直接用同一份 OSM 資料嘅路段點校正。 */
const OVERRIDES = {
  元朗市中心: [[22.44475, 114.03226]],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function lookup(name, { highwaysOnly }) {
  const url = new URL(ENDPOINT);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '20');
  url.searchParams.set('accept-language', 'zh-Hant');
  url.searchParams.set('bounded', '1');
  url.searchParams.set('viewbox', VIEWBOX);
  url.searchParams.set('q', name);
  const response = await fetch(url, { headers: { 'User-Agent': UA, accept: 'application/json' } });
  if (!response.ok) throw new Error(`Nominatim HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error('Nominatim 回應格式不符');

  const points = [];
  for (const row of rows) {
    if (highwaysOnly && row.category !== 'highway') continue;
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < 22.25 || lat > 22.55 || lon < 113.8 || lon > 114.15) continue;
    // 同名但太近（同一段路的重複結果）只留一個；保留約 1 公里間距，
    // 令同一條長街在屯門、元朗兩邊都有代表點。
    if (points.some((p) => Math.abs(p[0] - lat) < 0.01 && Math.abs(p[1] - lon) < 0.01)) continue;
    points.push([Number(lat.toFixed(5)), Number(lon.toFixed(5))]);
    if (points.length >= (highwaysOnly ? 5 : 1)) break;
  }
  return points;
}

const places = [];
let missing = [];

for (const name of STREETS) {
  const queries = STREET_ALIASES[name] ?? [name];
  const points = [];
  for (const query of queries) {
    let found = [];
    try {
      found = await lookup(query, { highwaysOnly: true });
    } catch (error) {
      console.warn(`查詢「${query}」失敗：`, error.message);
    }
    for (const point of found) {
      if (points.some((p) => Math.abs(p[0] - point[0]) < 0.006 && Math.abs(p[1] - point[1]) < 0.006)) continue;
      points.push(point);
    }
    await sleep(1100);
  }
  if (points.length === 0) missing.push(`街道:${name}`);
  else places.push({ n: name, k: 'street', pts: points.slice(0, 8) });
}

for (const name of AREAS) {
  const pts = OVERRIDES[name] ?? (await lookup(name, { highwaysOnly: false }));
  if (pts.length === 0) missing.push(`地區:${name}`);
  else places.push({ n: name, k: 'area', pts: pts.slice(0, 1) });
  await sleep(1100);
}

mkdirSync(new URL('../src/data/', import.meta.url), { recursive: true });
writeFileSync(
  OUT,
  `${JSON.stringify({ generated: new Date().toISOString().slice(0, 10), source: 'OpenStreetMap Nominatim (ODbL 1.0)', places })}\n`,
  'utf8',
);

console.log(`寫入 ${places.length} 個地區／街道（${places.reduce((n, p) => n + p.pts.length, 0)} 個點）`);
if (missing.length > 0) console.warn('搵唔到：', missing.join('、'));
console.log(`輸出：${OUT.pathname}`);
