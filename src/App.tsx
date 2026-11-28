import React, { useEffect, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useFamilyStore } from './stores/useFamilyStore.ts';
import {
  ensureAuthSession,
  getAuthToken,
  hasMasterAdminBackupSession,
  restoreMasterAdminSession,
} from './utils/api.ts';
import { ThemeProvider } from './components/ui/ThemeProvider.tsx';
import { ToastContainer } from './components/ui/ToastContainer.tsx';
import { ErrorBoundary } from './components/ui/ErrorBoundary.tsx';
import { PageSkeleton } from './components/ui/PageSkeleton.tsx';
import { AppLayout } from './layouts/AppLayout.tsx';
import { RegisterPage } from './pages/public/RegisterPage.tsx';

// Family Tree Page (Lazy Loaded)
const FamilyTreePage = React.lazy(() =>
  import('./pages/family/FamilyTreePage.tsx').then((m) => ({ default: m.FamilyTreePage }))
);

const SuperAdminDashboard = React.lazy(() =>
  import('./pages/admin/SuperAdminDashboard.tsx').then((m) => ({ default: m.SuperAdminDashboard }))
);

const MasterAdminAuthPage = React.lazy(() =>
  import('./pages/admin/MasterAdminAuthPage.tsx').then((m) => ({ default: m.MasterAdminAuthPage }))
);

function RouteFallback() {
  return <PageSkeleton />;
}

function SuperAdminRoute({ children }: { children: React.ReactNode }) {
  if (typeof localStorage !== 'undefined' && hasMasterAdminBackupSession()) {
    restoreMasterAdminSession();
    localStorage.removeItem('familyroots_master_impersonation');
  }

  const role = typeof localStorage !== 'undefined' ? (localStorage.getItem('familyroots_user_role') || '').toUpperCase() : '';
  const token = typeof localStorage !== 'undefined' ? getAuthToken() : null;
  const hasRefresh = typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('familyroots_refresh_token'));

  if (role !== 'SUPER_ADMIN' || (!token && !hasRefresh)) {
    return <Navigate to="/access/masteradmin" replace />;
  }

  return <>{children}</>;
}

function FamilyTreeRoute({ children }: { children: React.ReactNode }) {
  const role = typeof localStorage !== 'undefined' ? (localStorage.getItem('familyroots_user_role') || '').toUpperCase() : '';
  const isImpersonating = typeof localStorage !== 'undefined' && localStorage.getItem('familyroots_master_impersonation');
  const token = typeof localStorage !== 'undefined' ? getAuthToken() : null;
  const hasRefresh = typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('familyroots_refresh_token'));

  if (!token && !hasRefresh) {
    return <Navigate to="/" replace />;
  }
  if (role === 'SUPER_ADMIN' && !isImpersonating) {
    return <Navigate to="/master-admin/dashboard" replace />;
  }
  return <>{children}</>;
}

export default function App() {
  useEffect(() => {
    let mounted = true;
    async function initApp() {
      const path = typeof window !== 'undefined' ? window.location.pathname.toLowerCase() : '';
      const isAuthOrMasterRoute =
        path === '/' ||
        path === '/login' ||
        path === '/register' ||
        path === '/signup' ||
        path.startsWith('/access/masteradmin') ||
        path.startsWith('/auth/masteradmin') ||
        path.startsWith('/auth/masterlogin') ||
        path.startsWith('/masterlogin') ||
        path.startsWith('/master-admin') ||
        path.startsWith('/super-admin');
      if (isAuthOrMasterRoute) {
        return;
      }
      const token = await ensureAuthSession();
      if (mounted && token) {
        await useFamilyStore.getState().fetchFamilyTree();
      }
    }
    initApp();
    return () => {
      mounted = false;
    };
  }, []);

  // Always enforce pure light theme across the application
  useEffect(() => {
    document.documentElement.classList.remove('dark');
  }, []);

  return (
    <ThemeProvider>
      <ErrorBoundary>
        <BrowserRouter>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              {/* 1st Page: Signup / Registration */}
              <Route path="/" element={<RegisterPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route path="/signup" element={<RegisterPage />} />
              <Route path="/login" element={<RegisterPage />} />
              <Route path="/access/masteradmin" element={<MasterAdminAuthPage />} />
              <Route path="/auth/masteradmin" element={<Navigate to="/access/masteradmin" replace />} />
              <Route path="/auth/masterlogin" element={<Navigate to="/access/masteradmin" replace />} />
              <Route path="/masterlogin" element={<Navigate to="/access/masteradmin" replace />} />
              <Route path="/master-admin/login" element={<Navigate to="/access/masteradmin" replace />} />

              {/* Application Layout for Family Tree & Master Admin Dashboard */}
              <Route element={<AppLayout />}>
                <Route
                  path="/master-admin/dashboard"
                  element={
                    <SuperAdminRoute>
                      <SuperAdminDashboard />
                    </SuperAdminRoute>
                  }
                />
                <Route path="/master-admin" element={<Navigate to="/master-admin/dashboard" replace />} />
                <Route path="/super-admin/dashboard" element={<Navigate to="/master-admin/dashboard" replace />} />
                <Route path="/super-admin" element={<Navigate to="/master-admin/dashboard" replace />} />
                <Route
                  path="/family/tree"
                  element={
                    <FamilyTreeRoute>
                      <FamilyTreePage />
                    </FamilyTreeRoute>
                  }
                />
                <Route
                  path="/tree"
                  element={
                    <FamilyTreeRoute>
                      <FamilyTreePage />
                    </FamilyTreeRoute>
                  }
                />
                <Route path="/dashboard" element={<Navigate to="/family/tree" replace />} />
              </Route>

              {/* All other routes fallback to Signup or Family Tree */}
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
          <ToastContainer />
        </BrowserRouter>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
