import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSearchIndex,
  busStopsNear,
  findNearby,
  gpsAnchor,
  nearestStreet,
  normalizeName,
  resolveQuery,
  searchNearby,
  type RawBusStop,
  type RawLrtStation,
  type RawPlace,
  type RawTmlStation,
  type SearchPlace,
} from '../src/core/search.ts';

const TML: readonly RawTmlStation[] = [
  { code: 'TIS', name: '天水圍', lat: 22.4579, lon: 113.9997 },
  { code: 'YUL', name: '元朗', lat: 22.446, lon: 114.0352 },
  { code: 'TUM', name: '屯門', lat: 22.3947, lon: 113.973 },
];

const LRT: readonly RawLrtStation[] = [
  { code: '500', name: '天榮', area: '天水圍', lat: 22.4597, lon: 114.0023 },
  { code: '590', name: '大棠路', area: '元朗', lat: 22.4445, lon: 114.0296 },
  { code: '280', name: '市中心', area: '屯門', lat: 22.3914, lon: 113.975 },
];

const STOPS: readonly RawBusStop[] = [
  ['AAA', '天榮站 (TN001)', '天水圍', 22.4598, 114.0024],
  ['BBB', '屯門市中心總站 (TM001)', '屯門', 22.3915, 113.9751],
  ['CCC', '屯門市中心總站 (TM002)', '屯門', 22.3916, 113.9752],
  ['DDD', '青山公路－藍地 (TM003)', '屯門', 22.4187, 113.9819],
  ['EEE', '天水圍站 (YL001)', '元朗', 22.4579, 113.9998],
];

const PLACES: readonly RawPlace[] = [
  { n: '青山公路', k: 'street', pts: [[22.3798, 113.9805], [22.4448, 114.0333]] },
  { n: '流浮山', k: 'area', pts: [[22.4674, 113.9841]] },
];

function index(): SearchPlace[] {
  return buildSearchIndex({ tml: TML, lrt: LRT, stops: STOPS, places: PLACES });
}

test('normalizeName 去掉空白同全形括號', () => {
  assert.equal(normalizeName(' 屯門 市中心 '), '屯門市中心');
  assert.equal(normalizeName('天水圍（北）'), '天水圍(北)');
});

test('建立索引包含所有交通工具同同名街道的每個代表點', () => {
  const places = index();
  assert.equal(places.length, TML.length + LRT.length + STOPS.length + 3);
  assert.equal(places.filter((place) => place.kind === 'bus').length, STOPS.length);
  assert.equal(places.filter((place) => place.kind === 'street').length, 2);
});

test('站名完全相符時用屯馬綫站', () => {
  const match = resolveQuery('天水圍', index());
  assert.equal(match.anchor?.kind, 'tml');
  assert.equal(match.anchor?.label, '天水圍');
  assert.deepEqual(match.anchor?.point, { lat: 22.4579, lon: 113.9997 });
});

test('查詢「天水圍站」都搵到天水圍', () => {
  const match = resolveQuery('天水圍站', index());
  assert.equal(match.anchor?.kind, 'tml');
  assert.equal(match.anchor?.label, '天水圍');
});

test('輕鐵站名優先過同名街道', () => {
  const match = resolveQuery('大棠路', index());
  assert.equal(match.anchor?.kind, 'lrt');
  assert.equal(match.anchor?.label, '大棠路');
});

test('巴士站同名多個站時取中心', () => {
  const match = resolveQuery('屯門市中心總站', index());
  assert.equal(match.anchor?.kind, 'bus');
  assert.equal(match.anchor?.label, '屯門市中心總站');
  if (!match.anchor) throw new Error('missing anchor');
  assert.ok(Math.abs(match.anchor.point.lat - 22.39155) < 0.0002);
});

test('長街會揀最接近參考點的一段', () => {
  const reference = { lat: 22.4448, lon: 114.0333 };
  const match = resolveQuery('青山公路', index(), reference);
  assert.equal(match.anchor?.kind, 'street');
  assert.equal(match.anchor?.matched, 2);
  assert.deepEqual(match.anchor?.point, { lat: 22.4448, lon: 114.0333 });
});

test('地區名用 OSM 代表點', () => {
  const match = resolveQuery('流浮山', index());
  assert.equal(match.anchor?.kind, 'area');
  assert.deepEqual(match.anchor?.point, { lat: 22.4674, lon: 113.9841 });
});

test('搵唔到就回 null，唔會亂指一個地方', () => {
  assert.equal(resolveQuery('呢個地方唔存在', index()).anchor, null);
  assert.equal(searchNearby('呢個地方唔存在', index()), null);
});

test('附近交通按距離排序、受半徑限制', () => {
  const outcome = searchNearby('天水圍', index());
  if (!outcome) throw new Error('missing outcome');
  assert.equal(outcome.anchor.kind, 'tml');
  assert.deepEqual(outcome.bus.map((hit) => hit.id), ['EEE', 'AAA']);
  assert.ok(outcome.bus[0] && outcome.bus[0].meters < 100);
  assert.ok(outcome.bus[1] && outcome.bus[1].meters > outcome.bus[0].meters);
  const meters = outcome.lrt.map((hit) => hit.meters);
  assert.deepEqual([...meters].sort((a, b) => a - b), meters);
});

test('600 米以外嘅巴士站唔會當成附近', () => {
  const outcome = findNearby(gpsAnchor({ lat: 22.4445, lon: 114.0296 }), index());
  // 大棠路站附近 600 米冇巴士站（DDD 喺藍地）。
  assert.equal(outcome.bus.length, 0);
  assert.equal(outcome.lrt[0]?.name, '大棠路');
  assert.ok((outcome.lrt[0]?.meters ?? 999) < 100);
});

test('同名巴士站只保留最近一個，唔會被同一站名洗版', () => {
  const outcome = findNearby(gpsAnchor({ lat: 22.39155, lon: 113.97515 }), index());
  const names = outcome.bus.map((hit) => hit.name);
  assert.equal(names.filter((name) => name === '屯門市中心總站').length, 1);
});

test('巴士跟隨位置：最近街道用最近嘅代表點', () => {
  const near = nearestStreet({ lat: 22.4448, lon: 114.0333 }, index());
  assert.equal(near?.name, '青山公路');
  assert.ok((near?.meters ?? 999) < 5);
});

test('巴士跟隨位置：街道太遠就唔亂報街名', () => {
  assert.equal(nearestStreet({ lat: 22.401, lon: 114.0 }, index(), 100), null);
});

test('巴士跟隨位置：回傳半徑內最近巴士站並去重', () => {
  const hits = busStopsNear({ lat: 22.4579, lon: 113.9997 }, index(), 600, 4);
  assert.deepEqual(hits.map((hit) => hit.id), ['EEE', 'AAA']);
  assert.equal(hits[0]?.kind, 'bus');
});

test('巴士跟隨位置：半徑外回空', () => {
  assert.equal(busStopsNear({ lat: 22.4445, lon: 114.0296 }, index(), 600, 4).length, 0);
});
