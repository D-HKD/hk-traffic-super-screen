import type { GpsState } from '../api/types.ts';
import { TML_STATIONS } from '../api/mtr.ts';
import { LRT_STATIONS } from '../core/places.ts';
import {
  DEFAULT_REFERENCE,
  SUGGESTED_QUERIES,
  buildSearchIndex,
  findNearby,
  gpsAnchor,
  searchNearby,
  type NearbyHit,
  type RawBusStop,
  type RawPlace,
  type SearchOutcome,
  type SearchPlace,
} from '../core/search.ts';
import { byId, h, replace } from '../lib/dom.ts';

export interface SearchHandlers {
  readonly getGps: () => GpsState;
  readonly onLocate: () => void;
  readonly onPick: (kind: 'tml' | 'lrt' | 'bus', id: string, name: string) => void;
  readonly onOpenMap: (label: string, point: { readonly lat: number; readonly lon: number }) => void;
}

export interface SearchController {
  /** 每次 store 更新都叫一次（用嚟完成「我附近」定位後重繪）。 */
  refresh(): void;
  prefetch(): void;
  close(): void;
}

const MIN_QUERY_LENGTH = 2;

let indexPromise: Promise<readonly SearchPlace[]> | null = null;

/** 第一次用先下載站點座標（lazy chunk），之後 cache 喺記憶體。 */
function loadPlaces(): Promise<readonly SearchPlace[]> {
  indexPromise ??= (async () => {
    const [stopsModule, placesModule] = await Promise.all([
      import('../data/stops.json'),
      import('../data/places.json'),
    ]);
    const stops = stopsModule.default.stops as unknown as RawBusStop[];
    const places = placesModule.default.places as unknown as RawPlace[];
    return buildSearchIndex({ tml: TML_STATIONS, lrt: LRT_STATIONS, stops, places });
  })().catch((error: unknown) => {
    indexPromise = null;
    throw error;
  });
  return indexPromise;
}

function metersText(meters: number): string {
  return meters < 1000 ? `${meters} 米` : `${(meters / 1000).toFixed(1)} 公里`;
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function initSearch(handlers: SearchHandlers): SearchController {
  const input = byId<HTMLInputElement>('search-input');
  const clearBtn = byId<HTMLButtonElement>('search-clear');
  const gpsBtn = byId<HTMLButtonElement>('search-gps');
  const chips = byId('search-chips');
  const results = byId('search-results');
  const homeMain = byId('home-main');

  results.setAttribute('aria-live', 'polite');

  let places: readonly SearchPlace[] | null = null;
  let query = '';
  let mode: 'closed' | 'query' | 'locating' | 'gps' = 'closed';
  let timer: number | null = null;
  let renderToken = 0;

  const closeResults = (clearInput = false): void => {
    if (clearInput) input.value = '';
    query = '';
    mode = 'closed';
    renderToken += 1;
    results.hidden = true;
    homeMain.hidden = false;
    chips.hidden = false;
    clearBtn.hidden = input.value === '';
    replace(results);
  };

  const reveal = (): void => {
    results.hidden = false;
    homeMain.hidden = true;
    chips.hidden = true;
    clearBtn.hidden = false;
  };

  const showLoading = (text: string): void => {
    reveal();
    replace(
      results,
      h('div', { class: 'search-loading' }, h('span', { class: 'skeleton', aria: { hidden: 'true' } }), h('p', { text })),
    );
  };

  const closeBtn = (): HTMLElement =>
    h('button', { class: 'small-btn', type: 'button', on: { click: () => closeResults(true) } }, '清除');

  const suggestionButtons = (): HTMLElement =>
    h(
      'div',
      { class: 'search-chips search-chips--inline' },
      ...SUGGESTED_QUERIES.map((suggestion) =>
        h('button', { type: 'button', dataset: { query: suggestion }, text: suggestion }),
      ),
    );

  const emptyState = (title: string, detail: string): HTMLElement =>
    h(
      'div',
      { class: 'search-empty' },
      h('b', { text: title }),
      h('p', { text: detail }),
      suggestionButtons(),
    );

  const pick = (kind: 'tml' | 'lrt' | 'bus', id: string, name: string): void => {
    handlers.onPick(kind, id, name);
    closeResults(true);
  };

  const row = (hit: NearbyHit): HTMLElement => {
    const meta = hit.kind === 'tml' ? '西鐵（屯馬綫）' : hit.kind === 'lrt' ? `${hit.area}・輕鐵` : `巴士站${hit.area ? `・${hit.area}` : ''}`;
    return h(
      'button',
      {
        class: 'near-row',
        type: 'button',
        dataset: { kind: hit.kind, id: hit.id },
        on: { click: () => pick(hit.kind, hit.id, hit.name) },
      },
      h('span', { class: 'near-name' }, h('b', { text: hit.name }), h('small', { text: meta })),
      h('span', { class: 'near-dist', text: metersText(hit.meters) }),
    );
  };

  const group = (icon: string, title: string, hits: readonly NearbyHit[]): HTMLElement | null => {
    if (hits.length === 0) return null;
    return h(
      'section',
      { class: 'near-group' },
      h(
        'div',
        { class: 'near-group-head' },
        h('b', {}, h('span', { class: 'near-icon', text: icon }), title),
        h('small', { text: `${hits.length} 個` }),
      ),
      ...hits.map(row),
    );
  };

  const project = (outcome: SearchOutcome, title: string, subtitle: string): void => {
    const parts: HTMLElement[] = [
      h(
        'div',
        { class: 'search-head' },
        h('div', {}, h('b', { text: title }), h('small', { text: subtitle })),
        closeBtn(),
      ),
    ];

    const tml = group('🚆', '西鐵', outcome.tml);
    const lrt = group('🚋', '輕鐵', outcome.lrt);
    const bus = group('🚌', '巴士', outcome.bus);
    for (const block of [tml, lrt, bus]) if (block) parts.push(block);

    if (parts.length === 1) {
      parts.push(
        h('div', { class: 'search-empty search-empty--compact' }, h('b', { text: '附近搵唔到交通工具' }), h('p', { text: '試下將街名或站名輸入得更具體，或者用「我附近」重新定位。' })),
      );
    }

    parts.push(
      h(
        'div',
        { class: 'search-actions' },
        h('button', {
          class: 'wide-btn',
          type: 'button',
          on: { click: () => handlers.onOpenMap(outcome.anchor.label, outcome.anchor.point) },
        }, `在地圖開啟「${outcome.anchor.label}」→`),
        h('p', {
          class: 'source-note',
          text: '距離為直線距離。巴士站 800 米、輕鐵 1.5 公里、西鐵 4 公里內先會列出。',
        }),
      ),
    );

    reveal();
    replace(results, ...parts);
  };

  const reference = (): { point: { lat: number; lon: number }; usingGps: boolean } => {
    const gps = handlers.getGps();
    if (gps.lat !== null && gps.lon !== null) return { point: { lat: gps.lat, lon: gps.lon }, usingGps: true };
    return { point: DEFAULT_REFERENCE, usingGps: false };
  };

  const runQuery = async (text: string): Promise<void> => {
    query = text.trim();
    if (query.length < MIN_QUERY_LENGTH) {
      closeResults();
      return;
    }
    mode = 'query';
    const token = ++renderToken;
    showLoading('搜尋緊…');
    try {
      places ??= await loadPlaces();
    } catch {
      if (token === renderToken) {
        reveal();
        replace(results, emptyState('未能夠載入站點資料', '請檢查網絡後再試。搜尋索引只會下載一次。'));
      }
      return;
    }
    if (token !== renderToken) return;

    const { point, usingGps } = reference();
    const outcome = searchNearby(query, places, point);
    if (!outcome) {
      reveal();
      replace(
        results,
        h('div', { class: 'search-empty' }, h('b', { text: `搵唔到「${truncate(query, 20)}」` }), h('p', { text: '試下輸入區名、街名或者站名：' }), suggestionButtons()),
      );
      return;
    }

    // 站名／巴士站名係精確錨點，唔需要再講「以屯門市中心為中心」；
    // 街道／地區有名稱但冇單一座標，才要講清楚用邊一段做中心。
    const needsReference = outcome.anchor.kind === 'street' || outcome.anchor.kind === 'area';
    const referenceNote = usingGps ? '已參考你目前位置，揀最近嘅一段' : '未定位：以屯門市中心為中心';
    const subtitle = needsReference
      ? `以「${outcome.anchor.label}」最近嘅一點為中心・${referenceNote}・直線距離`
      : `以「${outcome.anchor.label}」為中心・直線距離`;
    project(outcome, `「${truncate(query, 16)}」附近`, subtitle);
  };

  const runGps = (gps: GpsState): void => {
    if (gps.lat === null || gps.lon === null) return;
    mode = 'gps';
    if (!places) {
      showLoading('載入站點資料…');
      void loadPlaces().then((loaded) => {
        places = loaded;
        runGps(handlers.getGps());
      });
      return;
    }
    const outcome = findNearby(gpsAnchor({ lat: gps.lat, lon: gps.lon }), places);
    project(outcome, '你附近', '以目前位置為中心・直線距離');
  };

  const setQuery = (text: string): void => {
    input.value = text;
    query = text.trim();
    input.focus();
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => void runQuery(text), 0);
  };

  chips.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-query]') : null;
    if (target?.dataset['query']) setQuery(target.dataset['query']);
  });

  results.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-query]') : null;
    if (target?.dataset['query']) setQuery(target.dataset['query']);
  });

  input.addEventListener('input', () => {
    clearBtn.hidden = input.value === '';
    const text = input.value.trim();
    if (text.length === 0) {
      closeResults();
      return;
    }
    if (text.length < MIN_QUERY_LENGTH) {
      closeResults();
      return;
    }
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => void runQuery(text), 220);
  });

  input.addEventListener('search', () => {
    if (timer !== null) window.clearTimeout(timer);
    const text = input.value.trim();
    if (text.length >= MIN_QUERY_LENGTH) void runQuery(text);
    else closeResults();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeResults(true);
      input.blur();
    }
  });

  input.addEventListener('focus', () => {
    void loadPlaces().then((loaded) => {
      places = loaded;
    }).catch(() => {
      /* 聚焦時預載失敗唔影響輸入；真正搜尋時會再試。 */
    });
  });

  clearBtn.addEventListener('click', () => {
    closeResults(true);
    input.focus();
  });

  gpsBtn.addEventListener('click', () => {
    const gps = handlers.getGps();
    if (gps.lat !== null && gps.lon !== null) {
      input.value = '';
      query = '';
      runGps(gps);
      return;
    }
    mode = 'locating';
    input.value = '';
    showLoading('定位中…');
    handlers.onLocate();
  });

  const controller: SearchController = {
    refresh() {
      if (mode !== 'locating') return;
      const gps = handlers.getGps();
      if (gps.lat !== null && gps.lon !== null) {
        runGps(gps);
        return;
      }
      if (gps.status === 'denied' || gps.status === 'unsupported') {
        closeResults(true);
        reveal();
        replace(results, emptyState('未能夠取得位置', '可以喺瀏覽器／系統設定開啟定位，或者直接輸入地區名稱搜尋。'));
      }
    },
    prefetch() {
      void loadPlaces().catch(() => {
        /* 背景預載失敗唔緊要，真正搜尋時會再試。 */
      });
    },
    close() {
      closeResults(true);
    },
  };

  return controller;
}

