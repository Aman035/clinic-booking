import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { useRoute } from './router';
import { Shell } from './components/Shell';
import { BookPage } from './pages/Book';
import { ManagePage } from './pages/Manage';
import { OfferPage } from './pages/Offer';
import './styles.css';

// The receptionist screen is a separate chunk, so patients on slow phones never download it.
const ReceptionPage = lazy(() => import('./pages/Reception'));
const InboxPage = lazy(() => import('./pages/Inbox'));

function App() {
  const route = useRoute();

  const manage = route.match(/^\/a\/([A-Za-z0-9_-]+)$/);
  if (manage)
    return (
      <Shell>
        <ManagePage token={manage[1]!} />
      </Shell>
    );

  const offer = route.match(/^\/w\/([A-Za-z0-9_-]+)$/);
  if (offer)
    return (
      <Shell>
        <OfferPage token={offer[1]!} />
      </Shell>
    );

  if (route === '/inbox') {
    return (
      <Suspense fallback={<p className="page">Loading…</p>}>
        <Shell>
          <InboxPage />
        </Shell>
      </Suspense>
    );
  }
  if (route.startsWith('/reception')) {
    return (
      <Suspense fallback={<p className="page">Loading…</p>}>
        <ReceptionPage />
      </Suspense>
    );
  }
  const rebook = route.match(/^\/book\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/);
  return (
    <Shell>
      <BookPage key={route} clinicId={rebook?.[1]} doctorId={rebook?.[2]} />
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
