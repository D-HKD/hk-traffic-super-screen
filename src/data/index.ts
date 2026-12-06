import { TML_STATIONS } from '../api/mtr.ts';
import { LRT_STATIONS } from '../core/places.ts';
import { buildSearchIndex, type RawBusStop, type RawPlace, type SearchPlace } from '../core/search.ts';

/**
 * 搜尋索引的共用載入器。
 *
 * 三個模式頁的搜尋列、巴士「跟隨我位置」都用同一份索引；
 * 兩個 JSON 檔（站點座標、街道代表點）係 lazy chunk，第一次用才下載。
 */
let indexPromise: Promise<readonly SearchPlace[]> | null = null;

export function loadSearchPlaces(): Promise<readonly SearchPlace[]> {
  indexPromise ??= (async () => {
    const [stopsModule, placesModule] = await Promise.all([import('./stops.json'), import('./places.json')]);
    return buildSearchIndex({
      tml: TML_STATIONS,
      lrt: LRT_STATIONS,
      stops: stopsModule.default.stops as unknown as RawBusStop[],
      places: placesModule.default.places as unknown as RawPlace[],
    });
  })().catch((error: unknown) => {
    indexPromise = null;
    throw error;
  });
  return indexPromise;
}
