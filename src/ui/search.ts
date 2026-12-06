import type { GpsState } from '../api/types.ts';
import {
  DEFAULT_REFERENCE,
  SUGGESTED_QUERIES,
  findNearby,
  gpsAnchor,
  searchNearby,
  type NearbyHit,
  type SearchOutcome,
} from '../core/search.ts';
import { loadSearchPlaces } from '../data/index.ts';
import { h, replace } from '../lib/dom.ts';

export type SearchScope = 'bus' | 'lrt' | 'tml';

export interface SearchHandlers {
  readonly getGps: () => GpsState;
  readonly onLocate: () => void;
  readonly onPick: (scope: SearchScope, id: string, name: string) => void;
  readonly onOpenMap: (label: string, point: { readonly lat: number; readonly lon: number }) => void;
}

export interface SearchController {
  /** 每次 store 更新都叫一次（用嚟完成「我附近」定位後重繪）。 */
  refresh(): void;
  prefetch(): void;
  close(): void;
}

const MIN_QUERY_LENGTH = 2;

const SCOPE_META = {
  bus: { title: '巴士站', group: '巴士', icon: '🚌', radius: '600 米', empty: '附近 600 米內冇巴士站' },
  lrt: { title: '輕鐵站', group: '輕鐵', icon: '🚋', radius: '1.5 公里', empty: '附近 1.5 公里內冇輕鐵站' },
  tml: { title: '西鐵站', group: '西鐵', icon: '🚆', radius: '4 公里', empty: '附近 4 公里內冇西鐵站' },
} as const;

function metersText(meters: number): string {
  return meters < 1000 ? `${meters} 米` : `${(meters / 1000).toFixed(1)} 公里`;
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function initSearch(view: HTMLElement, scope: SearchScope, handlers: SearchHandlers): SearchController {
  const input = view.querySelector<HTMLInputElement>('.mode-search-input');
  const clearBtn = view.querySelector<HTMLButtonElement>('.search-clear');
  const gpsBtn = view.querySelector<HTMLButtonElement>('.search-gps');
  const chips = view.querySelector<HTMLElement>('.search-chips');
  const results = view.querySelector<HTMLElement>('.mode-search-results');
  const body = view.querySelector<HTMLElement>('.mode-body');
  if (!input || !clearBtn || !gpsBtn || !chips || !results || !body) {
    throw new Error(`搜尋介面不完整：${scope}`);
  }

  results.setAttribute('aria-live', 'polite');

  const meta = SCOPE_META[scope];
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
    body.hidden = false;
    chips.hidden = false;
    clearBtn.hidden = input.value === '';
    replace(results);
  };

  const reveal = (): void => {
    results.hidden = false;
    body.hidden = true;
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
    h('div', { class: 'search-empty' }, h('b', { text: title }), h('p', { text: detail }), suggestionButtons());

  const pick = (hit: NearbyHit): void => {
    // 先收返搜尋結果、顯示面板，先至捲去指定站（隱藏元素 scrollIntoView 冇效）。
    closeResults(true);
    handlers.onPick(scope, hit.id, hit.name);
  };

  const row = (hit: NearbyHit): HTMLElement => {
    const sub =
      hit.kind === 'tml'
        ? '西鐵（屯馬綫）'
        : hit.kind === 'lrt'
          ? `${hit.area}・輕鐵`
          : `巴士站${hit.area ? `・${hit.area}` : ''}`;
    return h(
      'button',
      { class: 'near-row', type: 'button', on: { click: () => pick(hit) } },
      h('span', { class: 'near-name' }, h('b', { text: hit.name }), h('small', { text: sub })),
      h('span', { class: 'near-dist', text: metersText(hit.meters) }),
    );
  };

  const project = (outcome: SearchOutcome, title: string, subtitle: string): void => {
    const hits = outcome[scope];
    const parts: HTMLElement[] = [
      h('div', { class: 'search-head' }, h('div', {}, h('b', { text: title }), h('small', { text: subtitle })), closeBtn()),
    ];

    if (hits.length === 0) {
      parts.push(
        h(
          'div',
          { class: 'search-empty' },
          h('b', { text: meta.empty }),
          h('p', { text: `以「${outcome.anchor.label}」為中心，${meta.radius}內冇結果。試下其他區名或街名：` }),
          suggestionButtons(),
        ),
      );
    } else {
      parts.push(
        h(
          'section',
          { class: 'near-group' },
          h(
            'div',
            { class: 'near-group-head' },
            h('b', {}, h('span', { class: 'near-icon', text: meta.icon }), meta.group),
            h('small', { text: `${hits.length} 個・由近至遠` }),
          ),
          ...hits.map(row),
        ),
      );
    }

    parts.push(
      h(
        'div',
        { class: 'search-actions' },
        h(
          'button',
          {
            class: 'wide-btn',
            type: 'button',
            on: { click: () => handlers.onOpenMap(outcome.anchor.label, outcome.anchor.point) },
          },
          `在地圖開啟「${outcome.anchor.label}」→`,
        ),
        h('p', { class: 'source-note', text: '距離為直線距離。' }),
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

    let index;
    try {
      index = await loadSearchPlaces();
    } catch {
      if (token === renderToken) {
        reveal();
        replace(results, emptyState('未能夠載入站點資料', '請檢查網絡後再試。搜尋索引只會下載一次。'));
      }
      return;
    }
    if (token !== renderToken) return;

    const { point, usingGps } = reference();
    const outcome = searchNearby(query, index, point);
    if (!outcome) {
      reveal();
      replace(
        results,
        h(
          'div',
          { class: 'search-empty' },
          h('b', { text: `搵唔到「${truncate(query, 20)}」` }),
          h('p', { text: '試下輸入區名、街名或者站名：' }),
          suggestionButtons(),
        ),
      );
      return;
    }

    const needsReference = outcome.anchor.kind === 'street' || outcome.anchor.kind === 'area';
    const referenceNote = usingGps ? '已參考你目前位置，揀最近嘅一段' : '未定位：以屯門市中心為中心';
    const subtitle = needsReference
      ? `以「${outcome.anchor.label}」最近嘅一點為中心・${referenceNote}・直線距離`
      : `以「${outcome.anchor.label}」為中心・直線距離`;
    project(outcome, `「${truncate(query, 16)}」附近`, subtitle);
  };

  const runGps = async (gps: GpsState): Promise<void> => {
    if (gps.lat === null || gps.lon === null) return;
    mode = 'gps';
    const token = ++renderToken;
    showLoading('載入附近站點…');
    let index;
    try {
      index = await loadSearchPlaces();
    } catch {
      if (token === renderToken) reveal();
      replace(results, emptyState('未能夠載入站點資料', '請檢查網絡後再試。'));
      return;
    }
    if (token !== renderToken) return;
    project(findNearby(gpsAnchor({ lat: gps.lat, lon: gps.lon }), index), '你附近', '以目前位置為中心・直線距離');
  };

  const setQuery = (text: string): void => {
    input.value = text;
    input.focus();
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => void runQuery(text), 0);
  };

  view.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-query]') : null;
    if (target?.dataset['query']) setQuery(target.dataset['query']);
  });

  input.addEventListener('input', () => {
    clearBtn.hidden = input.value === '';
    const text = input.value.trim();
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
    void loadSearchPlaces().catch(() => {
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
      void runGps(gps);
      return;
    }
    mode = 'locating';
    input.value = '';
    showLoading('定位中…');
    handlers.onLocate();
  });

  return {
    refresh() {
      if (mode !== 'locating') return;
      const gps = handlers.getGps();
      if (gps.lat !== null && gps.lon !== null) {
        void runGps(gps);
        return;
      }
      if (gps.status === 'denied' || gps.status === 'unsupported') {
        closeResults(true);
        reveal();
        replace(
          results,
          emptyState('未能夠取得位置', '可以喺瀏覽器／系統設定開啟定位，或者直接輸入地區名稱搜尋。'),
        );
      }
    },
    prefetch() {
      void loadSearchPlaces().catch(() => {
        /* 背景預載失敗唔緊要，真正搜尋時會再試。 */
      });
    },
    close() {
      closeResults(true);
    },
  };
}
