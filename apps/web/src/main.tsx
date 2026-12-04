import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { ToastProvider } from './components/Toast';
import { DocPage } from './pages/DocPage';
import { Home } from './pages/Home';
import './styles.css';

const qc = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: true, retry: 1, staleTime: 0 } },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <BrowserRouter>
          <header className="topbar">
            <Link to="/" className="brand">Validoc</Link>
            <span className="muted">extraction review</span>
          </header>
          <main className="page">
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/doc/:id" element={<DocPage />} />
            </Routes>
          </main>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
