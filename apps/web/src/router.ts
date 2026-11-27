import { useEffect, useState } from 'react';

/**
 * Hash routing. The app is hosted as static files (GitHub Pages), which cannot rewrite deep
 * paths to index.html. With the route in the hash, a link like /#/a/<token> always loads.
 * A side benefit: the hash is never sent to the server, so link tokens stay out of web host logs.
 */
export function useRoute(): string {
  const [route, setRoute] = useState(() => window.location.hash.slice(1) || '/');
  useEffect(() => {
    const onChange = () => setRoute(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function navigate(path: string): void {
  window.location.hash = path;
}
