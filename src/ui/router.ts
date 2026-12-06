/**
 * 簡單 hash 路由。
 *
 * 五個 view：首頁、巴士、輕鐵、西鐵、來源。用 hash 而唔用 History API，
 * 係因為 GitHub Pages 冇 rewrite，直接開 `/#bus` 一定唔會 404。
 */

export type ViewName = 'home' | 'bus' | 'lrt' | 'tml' | 'sources';

export const VIEW_NAMES: readonly ViewName[] = ['home', 'bus', 'lrt', 'tml', 'sources'];

export function viewFromHash(hash: string = window.location.hash): ViewName {
  const name = hash.replace(/^#\/?/, '').trim();
  return (VIEW_NAMES as readonly string[]).includes(name) ? (name as ViewName) : 'home';
}

function applyView(view: ViewName): void {
  for (const name of VIEW_NAMES) {
    const section = document.getElementById(`view-${name}`);
    if (section) section.hidden = name !== view;
  }
  for (const link of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[data-view]'))) {
    link.classList.toggle('active', link.dataset['view'] === view);
  }
  document.body.dataset['view'] = view;
}

export function showView(view: ViewName): void {
  applyView(view);
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/** 切換 view；同一個 view 再按一次都會重設 scroll。 */
export function goView(view: ViewName): void {
  if (viewFromHash() === view) {
    showView(view);
    return;
  }
  window.location.hash = view;
}

export function initRouter(onChange?: (view: ViewName) => void): void {
  window.addEventListener('hashchange', () => {
    const view = viewFromHash();
    applyView(view);
    window.scrollTo({ top: 0, behavior: 'auto' });
    onChange?.(view);
  });
  applyView(viewFromHash());
}
