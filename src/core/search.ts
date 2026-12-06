/**
 * 搜尋：輸入地區、街道或站名 → 搵出附近嘅公共交通。
 *
 * 全部係本機資料，唔會將搜尋字眼送去任何伺服器：
 *   - 屯馬綫 5 個站、輕鐵 64 個站（`src/config.ts`，同 GPS 選站用同一份座標）
 *   - 九巴 1,013 個站（`src/data/stops.json`，由 `tools/build-stop-index.mjs` 產生）
 *   - 主要街道／地區代表點（`src/data/places.json`，OpenStreetMap Nominatim，ODbL）
 *
 * 呢個檔案只做純計算，所以可以直接用 node:test 測。
 */

export interface GeoPoint {
  readonly lat: number;
  readonly lon: number;
}

export type PlaceKind = 'tml' | 'lrt' | 'bus' | 'street' | 'area';

export interface SearchPlace {
  readonly kind: PlaceKind;
  /** 屯馬綫站號／輕鐵站號／九巴站號／地區或街道名（同名多點加 #n）。 */
  readonly id: string;
  /** 顯示名（巴士站保留站號後綴，方便對應落車站）。 */
  readonly name: string;
  /** 正規化後用來比對的名稱（巴士站已去掉 (TM123) 後綴）。 */
  readonly base: string;
  /** 再去掉所有括號內容的名稱，例如「屯門碼頭(兆禧苑)」→「屯門碼頭」。 */
  readonly core: string;
  readonly area: string;
  readonly point: GeoPoint;
}

export interface RawTmlStation {
  readonly code: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
}

export interface RawLrtStation extends RawTmlStation {
  readonly area: string;
}

/** 九巴站：[站號, 站名, 區, 緯度, 經度]（同 tools/build-stop-index.mjs 的輸出格式一致）。 */
export type RawBusStop = readonly [string, string, string, number, number];

export interface RawPlace {
  readonly n: string;
  readonly k: 'street' | 'area';
  readonly pts: readonly (readonly [number, number])[];
}

export interface SearchIndexInput {
  readonly tml: readonly RawTmlStation[];
  readonly lrt: readonly RawLrtStation[];
  readonly stops: readonly RawBusStop[];
  readonly places: readonly RawPlace[];
}

const DEFAULT_REFERENCE: GeoPoint = { lat: 22.3914, lon: 113.975 }; // 屯門市中心
const EARTH_RADIUS_KM = 6371;

/** 搜尋結果的距離門檻（米）──超過就唔算「附近」，寧願講冇。 */
export const NEARBY_RADIUS_M = {
  tml: 4000,
  lrt: 1500,
  bus: 600,
} as const;

const NEARBY_LIMIT = {
  tml: 2,
  lrt: 4,
  bus: 8,
} as const;

/** 常見查詢，畀「搵唔到」時做提示。 */
export const SUGGESTED_QUERIES = ['屯門', '元朗', '天水圍', '兆康', '青山公路', '洪水橋'] as const;

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLon = (b.lon - a.lon) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 全形括號、空白、標點都當同一個意思；香港地名多數用繁體，唔做簡繁轉換。 */
export function normalizeName(text: string): string {
  return text
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[・,，。．.、：:]/g, '');
}

/** 去掉九巴站名尾部的站號，例如「屯門碼頭(兆禧苑) (TM633)」→「屯門碼頭(兆禧苑)」。 */
function stripStopCode(name: string): string {
  return name
    .replace(/\s*\([a-z]{2}\d{3}[a-z]?\)\s*$/i, '')
    .replace(/\s*\(\s*\)\s*$/, '')
    .trim();
}

function stripBrackets(name: string): string {
  return name.replace(/\([^()]*\)/g, '');
}

function kindBoost(kind: PlaceKind): number {
  switch (kind) {
    case 'tml':
      return 4;
    case 'lrt':
      return 3;
    case 'street':
    case 'area':
      return 2;
    case 'bus':
      return 1;
  }
}

/** 建立統一搜尋索引。街道／地區每個代表點各自一項，方便揀最近的一點。 */
export function buildSearchIndex(input: SearchIndexInput): SearchPlace[] {
  const places: SearchPlace[] = [];

  for (const station of input.tml) {
    places.push({
      kind: 'tml',
      id: station.code,
      name: station.name,
      base: normalizeName(station.name),
      core: normalizeName(station.name),
      area: '',
      point: { lat: station.lat, lon: station.lon },
    });
  }

  for (const station of input.lrt) {
    places.push({
      kind: 'lrt',
      id: station.code,
      name: station.name,
      base: normalizeName(station.name),
      core: normalizeName(station.name),
      area: station.area,
      point: { lat: station.lat, lon: station.lon },
    });
  }

  for (const [id, name, area, lat, lon] of input.stops) {
    const base = normalizeName(stripStopCode(name));
    const core = normalizeName(stripBrackets(stripStopCode(name)));
    places.push({ kind: 'bus', id, name, base, core, area, point: { lat, lon } });
  }

  for (const place of input.places) {
    place.pts.forEach(([lat, lon], index) => {
      places.push({
        kind: place.k,
        id: `${place.n}#${index}`,
        name: place.n,
        base: normalizeName(place.n),
        core: normalizeName(place.n),
        area: '',
        point: { lat, lon },
      });
    });
  }

  return places;
}

export interface ScoredPlace {
  readonly place: SearchPlace;
  readonly score: number;
}

/** 查詢詞去掉尾隨「站」再比一次，令「天水圍站」都搵到「天水圍」。 */
function queryVariants(query: string): readonly string[] {
  const normalized = normalizeName(query);
  if (normalized === '') return [];
  const withoutStation = normalized.replace(/站$/, '');
  if (withoutStation !== normalized && withoutStation.length >= 2) return [normalized, withoutStation];
  return [normalized];
}

function scoreOne(place: SearchPlace, query: string): number | null {
  const candidates = place.core !== place.base ? [place.base, place.core] : [place.base];
  let best: number | null = null;
  for (const name of candidates) {
    if (name === '') continue;
    let score: number | null = null;
    if (name === query) score = 100;
    else if (name.startsWith(query)) score = 86 - Math.min(20, name.length - query.length);
    else if (name.includes(query)) score = 66 - Math.min(20, name.length - query.length);
    if (score !== null && (best === null || score > best)) best = score;
  }
  return best;
}

export interface MatchResult {
  readonly matches: readonly ScoredPlace[];
  readonly anchor: SearchAnchor | null;
}

export interface SearchAnchor {
  readonly label: string;
  readonly kind: PlaceKind | 'gps';
  readonly point: GeoPoint;
  /** 符合搜尋字的索引項目數（可以係同一條街幾個點）。 */
  readonly matched: number;
}

function centroid(places: readonly SearchPlace[]): GeoPoint {
  let lat = 0;
  let lon = 0;
  for (const place of places) {
    lat += place.point.lat;
    lon += place.point.lon;
  }
  const count = Math.max(1, places.length);
  return { lat: lat / count, lon: lon / count };
}

function nearestTo(point: GeoPoint, places: readonly SearchPlace[]): SearchPlace {
  let best = places[0] as SearchPlace;
  let bestKm = Number.POSITIVE_INFINITY;
  for (const place of places) {
    const km = haversineKm(point, place.point);
    if (km < bestKm) {
      best = place;
      bestKm = km;
    }
  }
  return best;
}

function displayName(place: SearchPlace): string {
  return place.kind === 'bus' ? normalizeSpacing(stripStopCode(place.name)) : place.name;
}

function normalizeSpacing(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function spreadKm(places: readonly SearchPlace[]): number {
  if (places.length <= 1) return 0;
  const first = places[0] as SearchPlace;
  return places.reduce((max, place) => Math.max(max, haversineKm(first.point, place.point)), 0);
}

/**
 * 解析查詢：
 *   1. 站名完全相符（屯馬綫／輕鐵）→ 用該站
 *   2. 巴士站名完全相符 → 用同名各站的中心
 *   3. 地區／街道完全相符 → 用最近參考點的一點
 *   4. 部分相符 → 站優先；巴士站太多或者太分散就揀最近參考點
 */
export function resolveQuery(
  query: string,
  places: readonly SearchPlace[],
  reference: GeoPoint = DEFAULT_REFERENCE,
): MatchResult {
  const variants = queryVariants(query);
  if (variants.length === 0) return { matches: [], anchor: null };

  const scored: ScoredPlace[] = [];
  for (const place of places) {
    let best: number | null = null;
    for (const variant of variants) {
      const score = scoreOne(place, variant);
      if (score !== null && (best === null || score > best)) best = score;
    }
    if (best !== null) scored.push({ place, score: best + kindBoost(place.kind) });
  }

  if (scored.length === 0) return { matches: [], anchor: null };
  scored.sort((a, b) => b.score - a.score || a.place.name.length - b.place.name.length);

  const best = scored[0] as ScoredPlace;
  const exact = scored.filter((entry) => entry.score - kindBoost(entry.place.kind) >= 100);

  if (exact.length > 0) {
    const station = exact.find((entry) => entry.place.kind === 'tml' || entry.place.kind === 'lrt');
    if (station) {
      return {
        matches: scored,
        anchor: {
          label: displayName(station.place),
          kind: station.place.kind,
          point: station.place.point,
          matched: exact.length,
        },
      };
    }

    const bus = exact.filter((entry) => entry.place.kind === 'bus');
    if (bus.length > 0) {
      const point = bus.length === 1 ? (bus[0] as ScoredPlace).place.point : centroid(bus.map((entry) => entry.place));
      return {
        matches: scored,
        anchor: { label: displayName((bus[0] as ScoredPlace).place), kind: 'bus', point, matched: exact.length },
      };
    }

    const place = nearestTo(reference, exact.map((entry) => entry.place));
    return {
      matches: scored,
      anchor: { label: displayName(place), kind: place.kind, point: place.point, matched: exact.length },
    };
  }

  // 部分相符：站名永遠優先（例如「天瑞」→ 天瑞站）。
  const station = scored.find((entry) => entry.place.kind === 'tml' || entry.place.kind === 'lrt');
  if (station) {
    return {
      matches: scored,
      anchor: {
        label: displayName(station.place),
        kind: station.place.kind,
        point: station.place.point,
        matched: scored.length,
      },
    };
  }

  // 街道／地區：喺同名代表點入面揀最近參考點（有 GPS 就用 GPS）。
  if (best.place.kind === 'street' || best.place.kind === 'area') {
    const sameName = scored.filter((entry) => entry.place.kind === best.place.kind && entry.place.base === best.place.base);
    const point = nearestTo(reference, sameName.map((entry) => entry.place));
    return {
      matches: scored,
      anchor: { label: displayName(point), kind: point.kind, point: point.point, matched: sameName.length },
    };
  }

  const busMatches = scored.filter((entry) => entry.place.kind === 'bus').map((entry) => entry.place);
  const pool = busMatches.length > 0 ? busMatches : scored.map((entry) => entry.place);
  const spread = spreadKm(pool);
  const chosen = pool.length > 8 || spread > 2.5 ? nearestTo(reference, pool) : centroidPlace(pool);
  return {
    matches: scored,
    anchor: { label: displayName(chosen), kind: chosen.kind, point: chosen.point, matched: scored.length },
  };
}

/** 取中心，但保留一個有齊 name/kind 的項目；直接用中心點會失去顯示名。 */
function centroidPlace(places: readonly SearchPlace[]): SearchPlace {
  const center = centroid(places);
  const anchored = nearestTo(center, places);
  return { ...anchored, point: center };
}

export interface NearbyHit {
  readonly kind: 'tml' | 'lrt' | 'bus';
  readonly id: string;
  readonly name: string;
  readonly area: string;
  readonly point: GeoPoint;
  readonly meters: number;
}

export interface SearchOutcome {
  readonly anchor: SearchAnchor;
  readonly tml: readonly NearbyHit[];
  readonly lrt: readonly NearbyHit[];
  readonly bus: readonly NearbyHit[];
}

function hitsWithin(
  anchor: GeoPoint,
  places: readonly SearchPlace[],
  kinds: readonly PlaceKind[],
  radiusM: number,
  limit: number,
): NearbyHit[] {
  const candidates: { place: SearchPlace; meters: number }[] = [];
  for (const place of places) {
    if (!kinds.includes(place.kind)) continue;
    const meters = Math.round(haversineKm(anchor, place.point) * 1000);
    if (meters > radiusM) continue;
    candidates.push({ place, meters });
  }

  // 同名巴士站（例如「天瑞邨」南北行、幾個總站月台）只保留最近一個，
  // 避免「附近」清單被同一站名洗版；要搵另一個方向，入到巴士頁再揀。
  const nearestByName = new Map<string, { place: SearchPlace; meters: number }>();
  for (const candidate of candidates) {
    const key = candidate.place.kind === 'bus' ? candidate.place.base : candidate.place.id;
    const current = nearestByName.get(key);
    if (!current || candidate.meters < current.meters) nearestByName.set(key, candidate);
  }

  return [...nearestByName.values()]
    .sort((a, b) => a.meters - b.meters)
    .slice(0, limit)
    .map(({ place, meters }) => ({
      kind: place.kind as 'tml' | 'lrt' | 'bus',
      id: place.id,
      name: place.kind === 'bus' ? normalizeSpacing(stripStopCode(place.name)) : place.name,
      area: place.area,
      point: place.point,
      meters,
    }));
}

/** 以某點為中心，搵附近所有交通工具。 */
export function findNearby(anchor: SearchAnchor, places: readonly SearchPlace[]): SearchOutcome {
  return {
    anchor,
    tml: hitsWithin(anchor.point, places, ['tml'], NEARBY_RADIUS_M.tml, NEARBY_LIMIT.tml),
    lrt: hitsWithin(anchor.point, places, ['lrt'], NEARBY_RADIUS_M.lrt, NEARBY_LIMIT.lrt),
    bus: hitsWithin(anchor.point, places, ['bus'], NEARBY_RADIUS_M.bus, NEARBY_LIMIT.bus),
  };
}

/** 最近嘅街名（用 OSM 街道代表點）。搵唔到就回 null，唔會亂作一個街名。 */
export function nearestStreet(point: GeoPoint, places: readonly SearchPlace[], maxMeters = 1500): { name: string; meters: number } | null {
  let best: { name: string; meters: number } | null = null;
  for (const place of places) {
    if (place.kind !== 'street') continue;
    const meters = Math.round(haversineKm(point, place.point) * 1000);
    if (meters > maxMeters) continue;
    if (!best || meters < best.meters) best = { name: place.name, meters };
  }
  return best;
}

/** 巴士「跟隨我位置」用：最近嘅巴士站（同名只留最近一個）。 */
export function busStopsNear(
  point: GeoPoint,
  places: readonly SearchPlace[],
  radiusM: number = NEARBY_RADIUS_M.bus,
  limit: number = NEARBY_LIMIT.bus,
): NearbyHit[] {
  return hitsWithin(point, places, ['bus'], radiusM, limit);
}

/** 一次過完成「查詢 → 錨點 → 附近交通」。查詢唔到就 anchor 係 null。 */
export function searchNearby(
  query: string,
  places: readonly SearchPlace[],
  reference: GeoPoint = DEFAULT_REFERENCE,
): SearchOutcome | null {
  const match = resolveQuery(query, places, reference);
  if (!match.anchor) return null;
  return findNearby(match.anchor, places);
}

export { DEFAULT_REFERENCE };

/** 「我附近」用：以目前 GPS 座標做錨點。 */
export function gpsAnchor(point: GeoPoint): SearchAnchor {
  return { label: '你附近', kind: 'gps', point, matched: 0 };
}
