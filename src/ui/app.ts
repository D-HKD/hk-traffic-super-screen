import type { AppState } from '../api/types.ts';
import { renderAdvice } from './advice.ts';
import { renderBus, renderPort } from './bus.ts';
import { renderHomeSummaries } from './home.ts';
import { renderFavorites, type FavoritesHandlers } from './misc.ts';
import { renderLocation } from './location.ts';
import { renderMessages, renderRoads } from './roads.ts';
import { renderRail, type RailHandlers } from './rail.ts';
import { renderSources } from './sources.ts';
import { renderWeather } from './weather.ts';

export interface AppHandlers {
  readonly favorites: FavoritesHandlers;
  readonly rail: RailHandlers;
}

/**
 * 一次過重繪所有面板。
 *
 * store 只在有改動時通知，而且每個 slice 都是獨立 reference，
 * 所以「只改 GPS」不會令到站面板白白重建。
 * 隱藏緊嘅 view 都會照樣更新，切換過去就係最新資料。
 */
export function renderApp(state: AppState, handlers: AppHandlers): void {
  const now = new Date();
  renderAdvice(state);
  renderRail(state, now, handlers.rail);
  renderBus(state, now);
  renderPort(state);
  renderWeather(state.weather, now);
  renderRoads(state.traffic, state.roads, now);
  renderMessages(state.traffic, state.ui.filter);
  renderLocation(state.gps);
  renderSources(state, now);
  renderFavorites(state, handlers.favorites);
  renderHomeSummaries(state);
}
