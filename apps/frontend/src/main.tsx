import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { session } from './api';
import { AuthPage } from './pages/Auth';
import { Dashboard } from './pages/Dashboard';
import { Admin } from './pages/Admin';
import { ExamAdmin } from './pages/ExamAdmin';
import './styles.css';

const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

function Layout({ children }: { children: React.ReactNode }) {
  const nav = useNavigate();
  const role = session.role;
  return (
    <>
      <header>
        <strong>ParikshaHub</strong>
        {role === 'CANDIDATE' && <Link to="/">My application</Link>}
        {role && role !== 'CANDIDATE' && <Link to="/admin">Payments admin</Link>}
        {(role === 'EXAM_ADMIN' || role === 'SYSTEM_ADMIN') && <Link to="/exam-admin">Allocation &amp; cards</Link>}
        <span style={{ flex: 1 }} />
        {role ? <button onClick={() => { session.clear(); qc.clear(); nav('/login'); }}>Log out ({role})</button> : <Link to="/login">Log in</Link>}
      </header>
      <main>{children}</main>
    </>
  );
}

/** UX guard only. The REAL access control is enforced by the API on every request. */
function Protected({ roles, children }: { roles: 'candidate' | 'staff'; children: React.ReactNode }) {
  if (!session.token) return <Navigate to="/login" replace />;
  const isCandidate = session.role === 'CANDIDATE';
  if ((roles === 'candidate') !== isCandidate) return <Navigate to={isCandidate ? '/' : '/admin'} replace />;
  return <>{children}</>;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <Layout>
          <Routes>
            <Route path="/login" element={<AuthPage mode="login" />} />
            <Route path="/register" element={<AuthPage mode="register" />} />
            <Route path="/" element={<Protected roles="candidate"><Dashboard /></Protected>} />
            <Route path="/admin" element={<Protected roles="staff"><Admin /></Protected>} />
            <Route path="/exam-admin" element={<Protected roles="staff"><ExamAdmin /></Protected>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Layout>
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);
