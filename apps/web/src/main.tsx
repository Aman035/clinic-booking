import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { useRoute } from './router';
import { BookPage } from './pages/Book';
import { ManagePage } from './pages/Manage';
import './styles.css';

// The receptionist screen is a separate chunk, so patients on slow phones never download it.
const ReceptionPage = lazy(() => import('./pages/Reception'));

function App() {
  const route = useRoute();

  const manage = route.match(/^\/a\/([A-Za-z0-9_-]+)$/);
  if (manage) return <ManagePage token={manage[1]!} />;

  if (route.startsWith('/reception')) {
    return (
      <Suspense fallback={<p className="page">Loading…</p>}>
        <ReceptionPage />
      </Suspense>
    );
  }
  return <BookPage />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
