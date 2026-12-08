import React, { useState, useEffect } from 'react';
import { Outlet, useNavigate, useLocation, Link } from 'react-router-dom';
import { GitFork, LogOut, ShieldAlert, ShieldCheck, Eye, LayoutDashboard, KeyRound } from 'lucide-react';
import {
  AUTH_EXPIRED_EVENT,
  clearAuthTokens,
  restoreMasterAdminSession,
} from '../utils/api.ts';
import { useFamilyStore } from '../stores/useFamilyStore.ts';
import { useCollaborationStore } from '../stores/useCollaborationStore.ts';
import { NotificationBell } from '../components/navigation/NotificationBell.tsx';
import { AdminAccessModal } from '../components/genealogy/AdminAccessModal.tsx';

export const AppLayout: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [role, setRole] = useState<string>('ADMIN');
  const [impersonation, setImpersonation] = useState<{
    customerName: string;
    familyTreeName: string;
  } | null>(null);
  const [isAccessModalOpen, setIsAccessModalOpen] = useState(false);

  useEffect(() => {
    try {
      const stored = localStorage.getItem('familyroots_user_role') || localStorage.getItem('familyroots_selected_role');
      if (stored) {
        setRole(stored.toUpperCase());
      }
      const impRaw = localStorage.getItem('familyroots_master_impersonation');
      if (impRaw) {
        setImpersonation(JSON.parse(impRaw));
      } else {
        setImpersonation(null);
      }
    } catch {}
  }, [location.pathname]);

  const handleSignOut = () => {
    clearAuthTokens();
    localStorage.removeItem('familyroots_user_role');
    localStorage.removeItem('familyroots_master_impersonation');
    useFamilyStore.getState().resetFamilyState();
    useCollaborationStore.getState().resetCollaborationState();
    navigate('/');
  };

  useEffect(() => {
    const handleAuthExpired = () => {
      clearAuthTokens();
      localStorage.removeItem('familyroots_user_role');
      localStorage.removeItem('familyroots_master_impersonation');
      useFamilyStore.getState().resetFamilyState();
      useCollaborationStore.getState().resetCollaborationState();
      const targetLogin =
        location.pathname.startsWith('/master-admin') || location.pathname.startsWith('/super-admin')
          ? '/access/masteradmin'
          : '/';
      navigate(targetLogin, { replace: true });
    };

    window.addEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
    return () => {
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
    };
  }, [location.pathname, navigate]);

  const handleExitImpersonation = () => {
    const restored = restoreMasterAdminSession();
    localStorage.removeItem('familyroots_master_impersonation');
    setImpersonation(null);
    if (restored) {
      localStorage.setItem('familyroots_user_role', 'SUPER_ADMIN');
      navigate('/master-admin/dashboard');
    } else {
      // Pre-existing impersonation session without a saved Master Admin token: re-authenticate cleanly
      clearAuthTokens();
      localStorage.removeItem('familyroots_user_role');
      navigate('/access/masteradmin', { replace: true });
    }
  };

  const isSuperAdmin =
    role === 'SUPER_ADMIN' ||
    location.pathname.startsWith('/master-admin') ||
    location.pathname.startsWith('/super-admin');
  const isViewer = role === 'VIEWER';

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#F8FAFC] text-[#0F172A] antialiased select-none">
      {/* Sleek Minimal Header for Family Tree - All Clean Light Styling with Top-Priority Stacking Context */}
      <header className="h-14 border-b border-[#E2E8F0] bg-white flex items-center justify-between px-4 sm:px-6 shrink-0 relative z-[9999] overflow-visible shadow-xs">
        {/* Left: Brand Application Name & Active Role Indicator Stacked Directly Below */}
        <div className="flex items-center gap-3">
          <Link
            to={isSuperAdmin ? '/master-admin/dashboard' : '/family/tree'}
            onClick={(e) => {
              if (impersonation) {
                e.preventDefault();
                handleExitImpersonation();
              }
            }}
            className="flex items-center gap-2.5 hover:opacity-95"
            title="FamilyTree Navigation"
          >
            <div className="w-9 h-9 rounded-xl bg-[#2563EB] text-white flex items-center justify-center shadow-xs shrink-0">
              <GitFork className="w-5 h-5 text-white" />
            </div>
            <div className="flex flex-col items-start justify-center">
              <span className="font-extrabold text-[15px] sm:text-base text-[#0F172A] tracking-tight leading-tight">
                FamilyTree
              </span>
              {/* Active Role/Login Title Indicator Stacked Directly Below FamilyTree Title (Family tree routes only) */}
              {!isSuperAdmin && (
                isViewer ? (
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-sky-700 bg-sky-50 border border-sky-200/80 px-1.5 py-0.5 rounded-md mt-0.5 shadow-2xs leading-none">
                    <Eye className="w-2.5 h-2.5 text-sky-600" />
                    <span>Viewer</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-[#2563EB] bg-blue-50 border border-blue-200/80 px-1.5 py-0.5 rounded-md mt-0.5 shadow-2xs leading-none">
                    <ShieldCheck className="w-2.5 h-2.5 text-[#2563EB]" />
                    <span>Admin</span>
                  </span>
                )
              )}
            </div>
          </Link>

          {/* Master Admin Status Indicator (Isolated from Family Tree) */}
          {isSuperAdmin && (
            <div className="hidden sm:flex items-center ml-2 px-2.5 py-1 rounded-xl bg-indigo-50 border border-indigo-200 text-xs font-bold text-indigo-700 shadow-2xs">
              <LayoutDashboard className="w-3.5 h-3.5 text-indigo-600 mr-1" />
              <span>Master Admin Portal</span>
            </div>
          )}
        </div>

        {/* Right: Notification Bell (family trees only; hidden for Master Admin) & Sign Out */}
        <div className="flex items-center gap-2 relative z-[9999] overflow-visible">
          {!isSuperAdmin && !isViewer && (
            <button
              type="button"
              onClick={() => setIsAccessModalOpen(true)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-700 hover:text-[#2563EB] hover:bg-blue-50 border border-slate-200 transition-colors cursor-pointer bg-white"
              title="Access & Credentials Settings (Locked Login Codes & Password Updates)"
            >
              <KeyRound className="w-3.5 h-3.5 text-[#2563EB]" />
              <span className="hidden sm:inline">Access Settings</span>
            </button>
          )}

          {!isSuperAdmin && <NotificationBell />}

          <button
            type="button"
            onClick={handleSignOut}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-red-600 hover:bg-red-50 border border-slate-200 transition-colors cursor-pointer bg-white"
            title="Sign out and return to login page"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
        </div>
      </header>

      {/* Master Admin Impersonation Bar */}
      {impersonation && (
        <div className="bg-gradient-to-r from-indigo-950 via-slate-900 to-indigo-950 text-white px-4 py-2 text-xs font-medium flex items-center justify-between shadow-md shrink-0 border-b border-indigo-800/50 z-[9998]">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 bg-indigo-500/30 text-indigo-200 border border-indigo-400/30 px-2 py-0.5 rounded-md text-[11px] font-bold">
              <ShieldAlert className="w-3 h-3 text-indigo-300" />
              Master Admin Mode
            </span>
            <span className="text-slate-200">
              Inspecting family tree: <strong className="text-white">{impersonation.familyTreeName}</strong> (Customer: {impersonation.customerName})
            </span>
          </div>
          <button
            type="button"
            onClick={handleExitImpersonation}
            className="px-3 py-1 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-lg text-xs transition shadow-xs cursor-pointer flex items-center gap-1.5"
          >
            <span>Exit to Master Dashboard</span>
            <span>&rarr;</span>
          </button>
        </div>
      )}

      {/* Main Full-Height Canvas Area in Pure Light Color */}
      <main className="flex-1 w-full h-[calc(100vh-3.5rem)] overflow-hidden relative bg-[#F8FAFC]">
        <Outlet />
      </main>

      {/* Admin Access & Credentials Settings Modal */}
      {!isSuperAdmin && !isViewer && (
        <AdminAccessModal
          isOpen={isAccessModalOpen}
          onClose={() => setIsAccessModalOpen(false)}
        />
      )}
    </div>
  );
};
