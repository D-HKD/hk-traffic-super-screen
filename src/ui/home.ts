import type { AppState } from '../api/types.ts';
import { sortByNewest } from '../core/messages.ts';
import { ROAD_LIMITS, SPEED_BAND_LABEL, congestionBand, speedRatio } from '../core/speed.ts';
import { byId, setText } from '../lib/dom.ts';
import { clockText } from '../lib/format.ts';

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function roadsSummary(state: AppState): string {
  const snapshot = state.roads.data;
  if (!snapshot) {
    if (state.roads.state === 'error') return '車速更新失敗';
    return '載入車速…';
  }

  // 優先講屯門公路；冇數據就講第一條有數字的。
  const preferred = snapshot.roads.find((road) => road.id === 'tuenmun' && road.kmh !== null);
  const road = preferred ?? snapshot.roads.find((entry) => entry.kmh !== null);
  if (!road || road.kmh === null) return '4 條路暫無車速';

  const limit = ROAD_LIMITS[road.id];
  const band = congestionBand(speedRatio(road.kmh, limit));
  return `${road.name} ${Math.round(road.kmh)} km/h・${SPEED_BAND_LABEL[band]}`;
}

function newsSummary(state: AppState): string {
  const items = state.traffic.data;
  if (!items) {
    if (state.traffic.state === 'error') return '消息更新失敗';
    return '載入消息…';
  }
  if (items.length === 0) return '暫無消息';
  const sorted = sortByNewest(items);
  const latest = sorted[0];
  if (!latest) return '暫無消息';
  const time = latest.announcedAt ? clockText(latest.announcedAt) : '時間不詳';
  return `${time}｜${truncate(latest.heading, 18)}`;
}

/** 首頁兩張可展開細卡的摘要；detail 仍由原本的面板負責渲染。 */
export function renderHomeSummaries(state: AppState): void {
  setText(byId('roads-summary'), roadsSummary(state));
  setText(byId('news-summary'), newsSummary(state));
}
