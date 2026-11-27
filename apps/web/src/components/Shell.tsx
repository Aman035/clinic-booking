import type { ReactNode } from 'react';
import { Brand } from './Brand';

/** Patient-facing pages: a slim header and a single centred column. */
export function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="shell-header">
        <a href="#/" className="shell-header__home">
          <Brand />
        </a>
      </header>
      {children}
    </>
  );
}
