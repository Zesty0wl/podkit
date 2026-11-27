/** Placeholder shell; replaced by the core admin work (layout, sidebar, session loading). */
import { Suspense } from 'react';
import { ROUTES } from './routes';
import { matchPath, RouterProvider, useLocation } from './lib/router';

export function App() {
  const loc = useLocation();
  for (const r of ROUTES) {
    const params = matchPath(r.path, loc.pathname);
    if (params) {
      const C = r.component;
      return (
        <RouterProvider loc={loc} params={params}>
          <Suspense fallback={null}>
            <C />
          </Suspense>
        </RouterProvider>
      );
    }
  }
  return <p>Not found</p>;
}
