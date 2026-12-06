import './styles/base.css';
import './styles/extra.css';

import { errorMessage } from './api/client.ts';
import { fetchBusArrivals, loadBusStops, type BusStopRef } from './api/bus.ts';
import { fetchPortArrivals } from './api/port.ts';
import { fetchLrtStations } from './api/lrt.ts';
import { PartialFailureError, TML_CODES, fetchTmlBatch } from './api/mtr.ts';
import { fetchTrafficNews } from './api/traffic.ts';
import { idleSlice, type AlertFilter, type AppState, type ConnState, type GpsState, type Slice, type TrafficItem } from './api/types.ts';
import { fetchRoadSpeeds } from './api/roads.ts';
import { fetchWeather } from './api/weather.ts';
import { SEVERITY_LABEL, roadStatuses, sortByNewest } from './core/messages.ts';
import { nearestLrtStation, LRT_STATIONS, stationName } from './core/places.ts';
import { busStopsNear, nearestStreet } from './core/search.ts';
import { loadSearchPlaces } from './data/index.ts';
import { REFRESH_MS } from './config.ts';
import { currentPushState, subscribePush, unsubscribePush } from './push.ts';
import { Scheduler } from './core/scheduler.ts';
import { createStore } from './core/store.ts';
import { byId, on, setText } from './lib/dom.ts';
import { clockText } from './lib/format.ts';
import { showAdviceDetail } from './ui/advice.ts';
import { renderApp } from './ui/app.ts';
import { initChrome, type Chrome, type ModalBlock } from './ui/chrome.ts';
import { MAP_APP_LABEL, mapsUrl, pointMapsUrl, type MapApp } from './ui/location.ts';
import { initLrtPicker } from './ui/rail.ts';
import { initBusPicker, rememberBusStopName } from './ui/bus.ts';
import { busIcon, railStrip, trainIcon, tramIcon } from './ui/rail-art.ts';
import { initRouter, goView } from './ui/router.ts';
import { initSearch, type SearchController, type SearchScope } from './ui/search.ts';
import { registerServiceWorker } from './pwa.ts';

/* ---------------------------------------------------------------- 偏好設定 */

const PREF_KEY = 'hk-traffic-v2-prefs';

interface LastFix {
  lat: number;
  lon: number;
  /** 毫秒時間戳 */
  at: number;
}

interface Prefs {
  night: boolean;
  lrtStation: string;
  mapApp: MapApp;
  /**
   * 上次成功定位嘅座標。
   *
   * iPhone Safari 重新開網頁時唔會記得上次位置，而地理位置權限又一定要用戶手勢先問。
   * 所以我們自己記住上次座標：開頁面即刻可以顯示「上次定位」，唔需要再按掣；
   * 如果權限仍然有效，就會在背景靜靜更新。
   */
  lastFix: LastFix | null;
}

const DEFAULT_LRT_STATION = '500';

/** 舊版存的是站名（天榮），新版存站號（500）；讀取時自動換算。 */
function migrateStation(value: string): string {
  if (LRT_STATIONS.some((station) => station.code === value)) return value;
  const byName = LRT_STATIONS.find((station) => station.name === value);
  return byName?.code ?? DEFAULT_LRT_STATION;
}

function readLastFix(record: Record<string, unknown>): LastFix | null {
  const raw = record['lastFix'];
  if (typeof raw !== 'object' || raw === null) return null;
  const fix = raw as Record<string, unknown>;
  const lat = fix['lat'];
  const lon = fix['lon'];
  const at = fix['at'];
  if (typeof lat !== 'number' || typeof lon !== 'number' || typeof at !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  // 超過 24 小時當作過期，避免用很久以前的座標誤導。
  if (Date.now() - at > 24 * 60 * 60 * 1000) return null;
  return { lat, lon, at };
}

function emptyPrefs(): Prefs {
  return { night: false, lrtStation: DEFAULT_LRT_STATION, lastFix: null, mapApp: 'google' };
}

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (!raw) return emptyPrefs();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return emptyPrefs();
    const record = parsed as Record<string, unknown>;
    return {
      night: record['night'] === true,
      lrtStation: migrateStation(typeof record['lrtStation'] === 'string' ? record['lrtStation'] : DEFAULT_LRT_STATION),
      lastFix: readLastFix(record),
      mapApp: record['mapApp'] === 'amap' ? 'amap' : 'google',
    };
  } catch {
    return emptyPrefs();
  }
}

/** 只有真正有座標（ok 或 cached）才寫入 lastFix。 */
function lastFixOf(gps: GpsState): LastFix | null {
  if (gps.lat === null || gps.lon === null) return null;
  return { lat: gps.lat, lon: gps.lon, at: (gps.at ?? new Date()).getTime() };
}
function savePrefs(state: AppState): void {
  try {
    localStorage.setItem(
      PREF_KEY,
      JSON.stringify({ night: state.ui.night, lrtStation: state.ui.lrtStation, lastFix: lastFixOf(state.gps), mapApp: state.ui.mapApp }),
    );
  } catch {
    /* 私密模式可能不允許寫入，忽略即可 */
  }
}

/* ---------------------------------------------------------------- 狀態 */

const prefs = loadPrefs();

const store = createStore<AppState>({
  conn: 'loading',
  tml: idleSlice(),
  lrt: idleSlice(),
  bus: idleSlice(),
  port: idleSlice(),
  roads: idleSlice(),
  weather: idleSlice(),
  traffic: idleSlice(),
  gps: prefs.lastFix
    ? {
        status: 'cached',
        lat: prefs.lastFix.lat,
        lon: prefs.lastFix.lon,
        accuracyM: null,
        at: new Date(prefs.lastFix.at),
      }
    : { status: 'idle', lat: null, lon: null, accuracyM: null, at: null },
  ui: { night: prefs.night, filter: 'all', lrtStation: prefs.lrtStation, busStop: 'auto', mapApp: prefs.mapApp },
  busNearby: { located: false, street: null, stops: [] },
});

let chrome: Chrome | null = null;
let scheduler: Scheduler | null = null;
const searches: SearchController[] = [];

const seenTrafficIds = new Set<string>();
let firstTrafficLoad = true;

/* ---------------------------------------------------------------- slice 工具 */

function beginLoad<T>(slice: Slice<T>): Slice<T> {
  if (slice.data) return { ...slice, error: null };
  return { ...slice, state: 'loading', error: null };
}

function succeed<T>(data: T, fetchMs: number): Slice<T> {
  return { state: 'ok', data, updatedAt: new Date(), error: null, fetchMs };
}

function failed<T>(slice: Slice<T>, message: string): Slice<T> {
  return { ...slice, state: 'error', error: message };
}

/* ---------------------------------------------------------------- 通知 */

function notify(item: TrafficItem): void {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(`香港交通警報中心｜${SEVERITY_LABEL[item.severity]}`, {
      body: `${item.location ? `${item.location}：` : ''}${item.content}`,
      tag: item.id,
    });
  } catch {
    /* 部分平台（例如未安裝的 iOS Safari）會拋錯，忽略 */
  }
}

function surfaceAlert(item: TrafficItem): void {
  chrome?.popup({
    title: `${SEVERITY_LABEL[item.severity]}｜${item.heading}`,
    detail: `${item.location ? `${item.location}：` : ''}${item.content}`,
    time: item.announcedAt ? clockText(item.announcedAt) : '剛剛',
    severity: item.severity,
  });
  notify(item);
}

/* ---------------------------------------------------------------- 動作 */

/** Capacitor 原生定位外掛（APK 內使用，會彈 Android 系統權限對話框）。 */
interface CapacitorCoords {
  latitude: number;
  longitude: number;
  accuracy: number;
}

interface CapacitorGeolocation {
  /** 明確請求 Android runtime 權限（會彈系統對話框）。 */
  requestPermissions?(): Promise<{ location?: string; coarseLocation?: string }>;
  getCurrentPosition(options?: { enableHighAccuracy?: boolean; timeout?: number }): Promise<{ coords: CapacitorCoords }>;
}

function nativeGeolocation(): CapacitorGeolocation | null {
  const bridge = (globalThis as unknown as {
    Capacitor?: { Plugins?: { Geolocation?: CapacitorGeolocation } };
  }).Capacitor;
  const plugin = bridge?.Plugins?.Geolocation;
  return plugin && typeof plugin.getCurrentPosition === 'function' ? plugin : null;
}

function applyFix(coords: CapacitorCoords, silent: boolean): void {
  store.update({
    gps: {
      status: 'ok',
      lat: coords.latitude,
      lon: coords.longitude,
      accuracyM: coords.accuracy,
      at: new Date(),
    },
  });
  scheduler?.refresh('weather');
  // 巴士「自動」跟隨我位置附近街道，所以定位一變就要重新搵附近巴士站。
  if (store.get().ui.busStop === 'auto') scheduler?.refresh('bus');

  // 用真實座標切換到最近的輕鐵站（只影響輕鐵面板）；背景靜靜更新唔彈 toast。
  const nearest = nearestLrtStation({ lat: coords.latitude, lon: coords.longitude });
  if (nearest.km < 3) selectLrtStation(nearest.station.code, !silent);

  if (!silent) chrome?.toast('已定位', `±${Math.round(coords.accuracy)} 米`);
}

function applyGpsError(error: { message?: string }, silent: boolean): void {
  if (silent) return;
  store.update({ gps: { status: 'denied', lat: null, lon: null, accuracyM: null, at: null } });
  chrome?.toast('定位失敗', error.message ?? '未能取得位置');
}

/**
 * 取得位置。
 *
 * APK（Capacitor）內優先用原生外掛：Android WebView 的 navigator.geolocation
 * 需要 host app 實作權限回呼，經常靜靜失敗；原生外掛會直接彈系統權限框。
 * 瀏覽器內則照舊用 Web Geolocation API。
 */
function requestGps(silent = false): void {
  const current = store.get().gps;
  store.update({ gps: { ...current, status: 'locating' } });

  const native = nativeGeolocation();
  if (native) {
    // 先明確請求權限（Android 系統對話框），再取位置。
    Promise.resolve(native.requestPermissions ? native.requestPermissions() : undefined)
      .then(() => native.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 }))
      .then((position) => applyFix(position.coords, silent))
      .catch((error: unknown) => applyGpsError(error as { message?: string }, silent));
    return;
  }

  if (!('geolocation' in navigator)) {
    store.update({ gps: { status: 'unsupported', lat: null, lon: null, accuracyM: null, at: null } });
    chrome?.toast('此裝置不支援定位');
    return;
  }

  navigator.geolocation.getCurrentPosition(
    (position) => applyFix(position.coords, silent),
    (error) => applyGpsError(error, silent),
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60_000 },
  );
}
function maybeSilentRefresh(): void {
  const permissions = navigator.permissions;
  if (!permissions || typeof permissions.query !== 'function') return;
  permissions
    .query({ name: 'geolocation' as PermissionName })
    .then((status) => {
      if (status.state === 'granted') requestGps(true);
    })
    .catch(() => {
      /* 舊版 Safari 唔支援查詢 geolocation 權限，忽略即可 */
    });
}
/** 同步地圖選擇的按鈕狀態與「開啟」按鈕文字。 */
function syncMapChoice(): void {
  const app = store.get().ui.mapApp;
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.map-opt'))) {
    const on = button.dataset['map'] === app;
    button.setAttribute('aria-pressed', String(on));
    button.classList.toggle('is-on', on);
  }
  setText(byId('map-open-btn'), `在 ${MAP_APP_LABEL[app]} 開啟 →`);
}

function setMapApp(app: MapApp): void {
  const state = store.get();
  if (state.ui.mapApp === app) return;
  store.update({ ui: { ...state.ui, mapApp: app } });
  savePrefs(store.get());
  syncMapChoice();
}
function setNight(value: boolean): void {
  const state = store.get();
  store.update({ ui: { ...state.ui, night: value } });
  savePrefs(store.get());
  chrome?.setNight(value);
}

/**
 * 通知按鈕：三個狀態。
 * 1. 伺服器已設定 VAPID → 真正 Web Push（關掉頁面都收到）
 * 2. 伺服器未設定 → 退回「頁面開啟時的桌面通知」，並講清楚限制
 * 3. 已封鎖 → 提示去瀏覽器設定
 */
async function togglePush(): Promise<void> {
  const state = await currentPushState();

  if (state === 'unsupported') {
    chrome?.toast('此裝置不支援推送', 'iOS 需要先「加到主畫面」');
    return;
  }
  if (state === 'denied') {
    chrome?.setNotify('blocked');
    chrome?.toast('通知已被封鎖', '請在瀏覽器網站設定重新允許');
    return;
  }

  if (state === 'unconfigured') {
    const permission = await Notification.requestPermission();
    const granted = permission === 'granted';
    chrome?.setNotify(granted ? 'on' : 'off');
    chrome?.toast(
      granted ? '已開啟頁面通知' : '未開啟通知',
      granted ? '伺服器未設定推送，只會在此頁開啟時通知' : '可在瀏覽器網站設定重新允許',
    );
    return;
  }

  if (state === 'subscribed') {
    await unsubscribePush();
    chrome?.setNotify('off');
    chrome?.toast('已關閉推送', '唔會再收到背景通知');
    return;
  }

  let next: Awaited<ReturnType<typeof subscribePush>>;
  try {
    next = await subscribePush();
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error('[push] 訂閱失敗', error);
    chrome?.setNotify('off');
    chrome?.toast('推送訂閱失敗', detail);
    return;
  }
  chrome?.setNotify(next === 'subscribed' ? 'on' : 'off');
  chrome?.toast(
    next === 'subscribed' ? '已開啟交通推送' : '未能開啟推送',
    next === 'subscribed' ? '有新交通消息會推送到此裝置' : '請檢查通知權限',
  );
}

const FILTER_ORDER: readonly AlertFilter[] = ['all', 'latest', 'severe'];

function selectLrtStation(code: string, announce = false): void {
  const state = store.get();
  if (state.ui.lrtStation === code) return;
  store.update({ ui: { ...state.ui, lrtStation: code }, lrt: idleSlice() });
  savePrefs(store.get());
  scheduler?.refresh('lrt');
  if (announce) chrome?.toast('已切換車站', `${stationName(code)}站`);
}

function selectBusStop(id: string): void {
  const state = store.get();
  if (state.ui.busStop === id) return;
  store.update({ ui: { ...state.ui, busStop: id }, bus: idleSlice() });
  scheduler?.refresh('bus');
}
function cycleFilter(): void {
  const state = store.get();
  const index = FILTER_ORDER.indexOf(state.ui.filter);
  const next = FILTER_ORDER[(index + 1) % FILTER_ORDER.length];
  if (!next) return;
  store.update({ ui: { ...state.ui, filter: next } });
  chrome?.toast('篩選', next === 'all' ? '顯示全部' : next === 'latest' ? '只顯示最近一宗' : '只顯示事故／受阻');
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function openMap(): void {
  const state = store.get();
  const label = state.gps.lat !== null ? '我的位置' : '';
  window.open(mapsUrl(state.gps, state.ui.mapApp, label), '_blank', 'noopener');
}

function showAllAlerts(): void {
  const items = store.get().traffic.data ?? [];
  const lines = sortByNewest(items)
    .slice(0, 10)
    .map(
      (item) =>
        `${clockText(item.announcedAt ?? new Date())}｜${SEVERITY_LABEL[item.severity]}｜${item.location || '地點不詳'}｜${truncate(item.content || item.detail, 90)}`,
    );
  chrome?.modal('全部交通消息', lines.length > 0 ? [{ kind: 'list', label: `共 ${items.length} 則`, items: lines }] : [{ kind: 'text', text: '目前沒有交通消息。' }]);
}

function showRoadDetail(): void {
  const items = store.get().traffic.data ?? [];
  const blocks: ModalBlock[] = roadStatuses(items).map((status) => ({
    kind: 'row',
    label: status.road.name,
    value:
      status.count === 0
        ? '無相關消息'
        : `${status.count} 則${status.closed ? '（有受阻）' : ''}・最近 ${status.latest?.announcedAt ? clockText(status.latest.announcedAt) : '--'}`,
  }));
  blocks.push({
    kind: 'text',
    text: '比對方式：用運輸署消息的標題、內容、地點比對路名。所以「無相關消息」只代表消息流裡沒提到，唔等於路面暢順。',
  });
  chrome?.modal('道路比對詳情', blocks);
}

/* ---------------------------------------------------------------- 連線狀態 */

function computeConn(state: AppState): ConnState {
  if (!navigator.onLine) return 'offline';
  const slices = [state.tml, state.lrt, state.bus, state.roads, state.weather, state.traffic];
  if (slices.every((slice) => slice.state === 'idle' || slice.state === 'loading')) return 'loading';
  const errors = slices.filter((slice) => slice.state === 'error').length;
  if (errors === slices.length) return 'error';
  if (errors > 0) return 'stale';
  const now = Date.now();
  const stale = slices.some((slice) => slice.updatedAt !== null && now - slice.updatedAt.getTime() > 3 * 60_000);
  return stale ? 'stale' : 'live';
}

function latestSync(state: AppState): Date | null {
  return [state.tml, state.lrt, state.bus, state.roads, state.weather, state.traffic].reduce<Date | null>((newest, slice) => {
    if (!slice.updatedAt) return newest;
    if (!newest) return slice.updatedAt;
    return slice.updatedAt > newest ? slice.updatedAt : newest;
  }, null);
}

/* ---------------------------------------------------------------- 排程 */

function startJobs(sched: Scheduler): void {
  sched.add({
    name: 'tml',
    everyMs: REFRESH_MS.tml,
    async run(signal) {
      store.update({ tml: beginLoad(store.get().tml) });
      const started = performance.now();
      try {
        const map = await fetchTmlBatch(TML_CODES, { signal });
        const record: Partial<Record<string, import('./api/types').StationArrivals>> = {};
        for (const [code, value] of map) record[code] = value;
        store.update({ tml: succeed(record, performance.now() - started) });
      } catch (error) {
        if (error instanceof PartialFailureError) {
          const record: Partial<Record<string, import('./api/types').StationArrivals>> = {};
          for (const [code, value] of error.partial) record[code] = value;
          store.update({
            tml: { ...succeed(record, performance.now() - started), error: '部分車站失敗' },
          });
          return;
        }
        store.update({ tml: failed(store.get().tml, errorMessage(error)) });
      }
    },
  });

  sched.add({
    name: 'lrt',
    everyMs: REFRESH_MS.lrt,
    async run(signal) {
      store.update({ lrt: beginLoad(store.get().lrt) });
      const started = performance.now();
      try {
        const rows = await fetchLrtStations([store.get().ui.lrtStation], { signal });
        store.update({ lrt: succeed(rows, performance.now() - started) });
      } catch (error) {
        store.update({ lrt: failed(store.get().lrt, errorMessage(error)) });
      }
    },
  });

  sched.add({
    name: 'bus',
    everyMs: REFRESH_MS.bus,
    async run(signal) {
      store.update({ bus: beginLoad(store.get().bus) });
      const started = performance.now();
      try {
        const state = store.get();
        const chosen = state.ui.busStop;
        let stops: readonly BusStopRef[];

        if (chosen === 'auto') {
          const gps = state.gps;
          if (gps.lat === null || gps.lon === null) {
            stops = [];
            store.update({ busNearby: { located: false, street: null, stops: [] } });
          } else {
            const index = await loadSearchPlaces();
            const point = { lat: gps.lat, lon: gps.lon };
            const hits = busStopsNear(point, index, 600, 4);
            const nearby = hits.map((hit) => ({ id: hit.id, name: hit.name, meters: hit.meters }));
            stops = nearby;
            store.update({ busNearby: { located: true, street: nearestStreet(point, index)?.name ?? null, stops: nearby } });
          }
        } else {
          const list = await loadBusStops({ signal });
          const hit = list.find((stop) => stop.id === chosen);
          stops = hit ? [{ id: hit.id, name: hit.name }] : [];
        }

        const rows = await fetchBusArrivals(stops, new Date(), { signal });
        store.update({ bus: succeed(rows, performance.now() - started) });
      } catch (error) {
        store.update({ bus: failed(store.get().bus, errorMessage(error)) });
      }
    },
  });

  sched.add({
    name: 'port',
    everyMs: 60_000,
    async run(signal) {
      store.update({ port: beginLoad(store.get().port) });
      const started = performance.now();
      try {
        const rows = await fetchPortArrivals(new Date(), { signal });
        store.update({ port: succeed(rows, performance.now() - started) });
      } catch (error) {
        store.update({ port: failed(store.get().port, errorMessage(error)) });
      }
    },
  });
  sched.add({
    name: 'roads',
    everyMs: REFRESH_MS.roads,
    async run(signal) {
      store.update({ roads: beginLoad(store.get().roads) });
      const started = performance.now();
      try {
        const snapshot = await fetchRoadSpeeds({ signal });
        store.update({ roads: succeed(snapshot, performance.now() - started) });
      } catch (error) {
        store.update({ roads: failed(store.get().roads, errorMessage(error)) });
      }
    },
  });

  sched.add({
    name: 'traffic',
    everyMs: REFRESH_MS.traffic,
    async run(signal) {
      store.update({ traffic: beginLoad(store.get().traffic) });
      const started = performance.now();
      try {
        const items = await fetchTrafficNews({ signal });
        store.update({ traffic: succeed(items, performance.now() - started) });

        const fresh = items.filter((item) => !seenTrafficIds.has(item.id));
        for (const item of items) seenTrafficIds.add(item.id);

        if (firstTrafficLoad) {
          firstTrafficLoad = false;
          return;
        }

        const alertable = sortByNewest(fresh.filter((item) => item.msgState !== 'reopened' && item.severity !== 'notice'));
        const top = alertable[0];
        if (top) surfaceAlert(top);
      } catch (error) {
        store.update({ traffic: failed(store.get().traffic, errorMessage(error)) });
      }
    },
  });

  sched.add({
    name: 'weather',
    everyMs: REFRESH_MS.weather,
    async run(signal) {
      store.update({ weather: beginLoad(store.get().weather) });
      const started = performance.now();
      try {
        const gps = store.get().gps;
        const coords = gps.lat !== null && gps.lon !== null ? { lat: gps.lat, lon: gps.lon } : null;
        const reading = await fetchWeather(coords, { signal });
        store.update({ weather: succeed(reading, performance.now() - started) });
      } catch (error) {
        store.update({ weather: failed(store.get().weather, errorMessage(error)) });
      }
    },
  });
}

/* ---------------------------------------------------------------- 綁定 */

function bindActions(): void {
  on(byId('advice-detail-btn'), 'click', () => {
    if (chrome) showAdviceDetail(chrome);
  });
  on(byId('all-alerts-btn'), 'click', showAllAlerts);
  on(byId('alert-filter'), 'click', cycleFilter);
  on(byId('road-detail-btn'), 'click', showRoadDetail);
  on(byId('map-open-btn'), 'click', openMap);

  on(byId('header-warning'), 'click', () => {
    const reading = store.get().weather.data;
    if (!reading?.warning) return;
    chrome?.modal('天氣警告', [
      { kind: 'row', label: '生效中警告', value: reading.warning },
      { kind: 'row', label: '觀測站', value: reading.station },
      { kind: 'row', label: '觀測時間', value: reading.observedAt ? clockText(reading.observedAt) : '不詳' },
      { kind: 'text', text: '資料來自香港天文台 rhrread，只有警告標題，未包含生效時間同細則。' },
    ]);
  });

  // 站牌由 JS 動態產生，所以用事件委派（唔可以喺啟動時逐個綁）。
  on(byId('tml-stack'), 'click', (event) => {
    const target = event.target;
    const row = target instanceof Element ? target.closest('.station-row') : null;
    const code = row instanceof HTMLElement ? row.dataset['code'] : undefined;
    if (!code) return;
    scheduler?.refresh('tml');
    chrome?.toast('屯馬綫', `已要求重新整理 ${code}`);
  });

  // 巴士「跟隨我位置」但未定位時，清單入面會有「用我位置」按鈕。
  on(byId('bus-list'), 'click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action="locate"]') : null;
    if (target) requestGps();
  });
}

/* ---------------------------------------------------------------- 啟動 */

const activeScheduler = new Scheduler();
scheduler = activeScheduler;
startJobs(activeScheduler);

chrome = initChrome({ onNight: setNight, onNotify: () => void togglePush(), onGps: requestGps });

// 動感圖示只在啟動時掛一次，避免每 30 秒重繪時動畫由頭跳一次。
byId('tml-art').append(trainIcon());
byId('lrt-art').append(tramIcon());
byId('bus-art').append(busIcon());
byId('tml-strip').append(railStrip());

bindActions();
initLrtPicker({ selectLrtStation });
initBusPicker({ selectBusStop });

// 三大模式卡：唯一入口。唔用 <a>，因為要喺跳轉前確保資料 slice 已經存在。
for (const card of Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-card'))) {
  on(card, 'click', () => {
    const mode = card.dataset['mode'];
    if (mode === 'bus' || mode === 'lrt' || mode === 'tml') goView(mode);
  });
}

/**
 * 喺西鐵面板捲去指定站，並短暫高亮。
 * 搜尋結果揀西鐵站時用；面板每 30 秒重繪會清走 class，所以只係短暫提示。
 */
function highlightTmlStation(code: string): void {
  const row = document.querySelector<HTMLElement>(`#tml-stack .station-row[data-code="${code}"]`);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'auto' });
  row.classList.add('is-hit');
  window.setTimeout(() => row.classList.remove('is-hit'), 2600);
}

const searchHandlers = {
  getGps: () => store.get().gps,
  onLocate: () => requestGps(),
  onPick: (scope: SearchScope, id: string, name: string) => {
    if (scope === 'bus') {
      rememberBusStopName(id, name);
      selectBusStop(id);
      return;
    }
    if (scope === 'lrt') {
      selectLrtStation(id, true);
      return;
    }
    highlightTmlStation(id);
  },
  onOpenMap: (label: string, point: { readonly lat: number; readonly lon: number }) => {
    const app = store.get().ui.mapApp;
    window.open(pointMapsUrl(point, app, label), '_blank', 'noopener');
  },
};

// 搜尋列喺三個模式頁各自一份，結果只顯示該模式嘅站。
for (const [viewId, scope] of [
  ['view-bus', 'bus'],
  ['view-lrt', 'lrt'],
  ['view-tml', 'tml'],
] as const) {
  searches.push(initSearch(byId(viewId), scope, searchHandlers));
}

initRouter(() => {
  for (const controller of searches) controller.close();
});

chrome.setNight(prefs.night);

// 位置：上次座標會即刻顯示；若權限仍有效，背景靜靜更新（唔會彈提示）。
const fixAge = prefs.lastFix ? Date.now() - prefs.lastFix.at : Number.POSITIVE_INFINITY;
if (fixAge > 5 * 60_000) window.setTimeout(maybeSilentRefresh, 1200);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const at = store.get().gps.at?.getTime() ?? 0;
  if (Date.now() - at > 5 * 60_000) maybeSilentRefresh();
});

on(byId('gps-panel-btn'), 'click', () => requestGps());

syncMapChoice();
for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.map-opt'))) {
  on(button, 'click', () => {
    const value = button.dataset['map'];
    if (value === 'google' || value === 'amap') setMapApp(value);
  });
}

void currentPushState().then((state) => {
  chrome?.setNotify(state === 'subscribed' ? 'on' : state === 'denied' ? 'blocked' : 'off');
});

const appHandlers = {
  rail: {
    selectLrtStation,
  },
};

store.subscribe((state) => {
  renderApp(state, appHandlers);
  for (const controller of searches) controller.refresh();

  const conn = computeConn(state);
  if (conn !== state.conn) {
    store.update({ conn });
    return;
  }

  chrome?.setConn(state.conn);
  const latest = latestSync(state);
  chrome?.setFooter(latest ? `最後同步 ${clockText(latest)}` : '尚未同步');
  byId('last-sync').textContent = latest ? `最後同步 ${clockText(latest)}` : '尚未同步';
});

activeScheduler.start();
registerServiceWorker(() => chrome?.toast('有新版本', '重新載入即可套用'));

// 搜尋索引（站點座標）喺瀏覽器得閒時預載，第一次打開搜尋列就唔需要等。
const prefetchSearch = (): void => searches[0]?.prefetch();
if (typeof window.requestIdleCallback === 'function') {
  window.requestIdleCallback(prefetchSearch, { timeout: 4000 });
} else {
  window.setTimeout(prefetchSearch, 1500);
}
