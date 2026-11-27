import React, { useState, useEffect } from 'react';
import {
  X,
  Lock,
  KeyRound,
  ShieldCheck,
  Eye,
  EyeOff,
  AlertCircle,
  CheckCircle2,
  Users,
} from 'lucide-react';
import { Button } from '../ui/Button.tsx';
import { Input } from '../ui/Input.tsx';
import { authenticatedFetch } from '../../utils/api.ts';
import { useToastStore } from '../../stores/useToastStore.ts';

interface AdminAccessModalProps {
  isOpen: boolean;
  onClose: () => void;
  familyTreeId?: string;
}

export const AdminAccessModal: React.FC<AdminAccessModalProps> = ({
  isOpen,
  onClose,
  familyTreeId,
}) => {
  const { success: toastSuccess, error: toastError } = useToastStore();

  const [isSaving, setIsSaving] = useState(false);

  // Form states
  const [currentPassword, setCurrentPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);

  const [adminPassword, setAdminPassword] = useState('');
  const [confirmAdminPassword, setConfirmAdminPassword] = useState('');
  const [showAdminPassword, setShowAdminPassword] = useState(false);

  const [viewerPassword, setViewerPassword] = useState('');
  const [confirmViewerPassword, setConfirmViewerPassword] = useState('');
  const [showViewerPassword, setShowViewerPassword] = useState(false);

  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setCurrentPassword('');
      setShowCurrentPassword(false);
      setAdminPassword('');
      setConfirmAdminPassword('');
      setShowAdminPassword(false);
      setViewerPassword('');
      setConfirmViewerPassword('');
      setShowViewerPassword(false);
      setFormError(null);
      setFormSuccess(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    const cleanCurrentPass = currentPassword.trim();
    const cleanAdminPass = adminPassword.trim();
    const cleanConfirmAdmin = confirmAdminPassword.trim();
    const cleanViewerPass = viewerPassword.trim();
    const cleanConfirmViewer = confirmViewerPassword.trim();

    if (!cleanCurrentPass) {
      setFormError('Please enter your Current Password to verify your identity.');
      return;
    }

    if (!cleanAdminPass && !cleanViewerPass) {
      setFormError('Please enter a new Admin Password or Viewer Password to update.');
      return;
    }

    if (cleanAdminPass) {
      if (cleanAdminPass.length < 4) {
        setFormError('Admin password must be at least 4 characters long.');
        return;
      }
      if (cleanAdminPass !== cleanConfirmAdmin) {
        setFormError('Admin passwords do not match. Please re-enter.');
        return;
      }
    }

    if (cleanViewerPass) {
      if (cleanViewerPass.length < 4) {
        setFormError('Viewer password must be at least 4 characters long.');
        return;
      }
      if (cleanViewerPass !== cleanConfirmViewer) {
        setFormError('Viewer passwords do not match. Please re-enter.');
        return;
      }
    }

    try {
      setIsSaving(true);
      const res = await authenticatedFetch('/api/auth/access-credentials', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: cleanCurrentPass,
          adminPassword: cleanAdminPass || undefined,
          viewerPassword: cleanViewerPass || undefined,
          familyTreeId: familyTreeId || undefined,
        }),
      });

      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        const msg = json.message || 'Passwords updated successfully.';
        setFormSuccess(msg);
        toastSuccess(msg, 'Password Updated');
        setCurrentPassword('');
        setAdminPassword('');
        setConfirmAdminPassword('');
        setViewerPassword('');
        setConfirmViewerPassword('');

        setTimeout(() => {
          onClose();
        }, 1000);
      } else {
        const err = json?.error?.message || json?.message || 'Failed to update passwords.';
        setFormError(err);
        toastError(err);
      }
    } catch {
      const err = 'Unable to save password changes. Please check your connection.';
      setFormError(err);
      toastError(err);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div
        className="w-full max-w-lg rounded-2xl bg-white border border-[#CBD5E1] shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="access-settings-title"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-[#E2E8F0] bg-slate-50 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-blue-50 border border-blue-200 text-[#2563EB] flex items-center justify-center">
              <KeyRound className="w-4 h-4" />
            </div>
            <h3 id="access-settings-title" className="text-base font-bold text-[#0F172A] leading-tight">
              Access Settings
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 transition-colors cursor-pointer"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-4 flex-1">
          {formError && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          )}

          {formSuccess && (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span>{formSuccess}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Current Password Verification */}
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <Input
                label="Current Password *"
                type={showCurrentPassword ? 'text' : 'password'}
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder="Enter current password"
                leftIcon={<Lock className="w-3.5 h-3.5 text-slate-400" />}
                rightIcon={
                  <button
                    type="button"
                    onClick={() => setShowCurrentPassword((p) => !p)}
                    className="text-slate-400 hover:text-slate-600 cursor-pointer"
                    title={showCurrentPassword ? 'Hide password' : 'Show password'}
                  >
                    {showCurrentPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
                required
              />
            </div>

            {/* Admin Password */}
            <div className="p-4 rounded-xl bg-blue-50/40 border border-blue-100 space-y-3">
              <div className="text-xs font-bold text-blue-900 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-blue-600" />
                <span>Admin Password</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="New Admin Password"
                  type={showAdminPassword ? 'text' : 'password'}
                  value={adminPassword}
                  onChange={(e) => setAdminPassword(e.target.value)}
                  placeholder="Min 4 characters"
                  rightIcon={
                    <button
                      type="button"
                      onClick={() => setShowAdminPassword((p) => !p)}
                      className="text-slate-400 hover:text-slate-600 cursor-pointer"
                      title={showAdminPassword ? 'Hide password' : 'Show password'}
                    >
                      {showAdminPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  }
                />

                <Input
                  label="Confirm Admin Password"
                  type={showAdminPassword ? 'text' : 'password'}
                  value={confirmAdminPassword}
                  onChange={(e) => setConfirmAdminPassword(e.target.value)}
                  placeholder="Confirm password"
                />
              </div>
            </div>

            {/* Viewer Password */}
            <div className="p-4 rounded-xl bg-sky-50/40 border border-sky-100 space-y-3">
              <div className="text-xs font-bold text-sky-900 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-sky-600" />
                <span>Viewer Password</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="New Viewer Password"
                  type={showViewerPassword ? 'text' : 'password'}
                  value={viewerPassword}
                  onChange={(e) => setViewerPassword(e.target.value)}
                  placeholder="Min 4 characters"
                  rightIcon={
                    <button
                      type="button"
                      onClick={() => setShowViewerPassword((p) => !p)}
                      className="text-slate-400 hover:text-slate-600 cursor-pointer"
                      title={showViewerPassword ? 'Hide password' : 'Show password'}
                    >
                      {showViewerPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  }
                />

                <Input
                  label="Confirm Viewer Password"
                  type={showViewerPassword ? 'text' : 'password'}
                  value={confirmViewerPassword}
                  onChange={(e) => setConfirmViewerPassword(e.target.value)}
                  placeholder="Confirm password"
                />
              </div>
            </div>

            {/* Actions */}
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={isSaving}
                className="cursor-pointer"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                isLoading={isSaving}
                className="bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold cursor-pointer shadow-xs"
              >
                Update Passwords
              </Button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
