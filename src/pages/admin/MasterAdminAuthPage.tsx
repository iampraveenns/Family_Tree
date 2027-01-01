import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import {
  ShieldAlert,
  Lock,
  Mail,
  ArrowRight,
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
} from 'lucide-react';
import { Card } from '../../components/ui/Card.tsx';
import { Input } from '../../components/ui/Input.tsx';
import { PasswordInput } from '../../components/ui/PasswordInput.tsx';
import { Button } from '../../components/ui/Button.tsx';
import { setAuthTokens, clearMasterAdminBackupSession } from '../../utils/api.ts';
import { apiUrl } from '../../utils/apiConfig.ts';

export const MasterAdminAuthPage: React.FC = () => {
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const cleanEmail = email.trim();
    const cleanPassword = password.trim();

    if (!cleanEmail) {
      setErrorMessage('Master Admin email is required.');
      return;
    }

    if (!cleanPassword) {
      setErrorMessage('Master Admin password is required.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch(apiUrl('/api/access/masteradmin'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: cleanEmail,
          password: cleanPassword,
        }),
      });

      const json = await res.json().catch(() => null);

      if (res.ok && json?.success && json?.data?.accessToken) {
        clearMasterAdminBackupSession();
        setAuthTokens(json.data.accessToken, json.data.refreshToken);
        const userRole = json.data.user?.role || json.data.role || 'SUPER_ADMIN';
        localStorage.setItem('familyroots_user_role', userRole);
        localStorage.removeItem('familyroots_master_impersonation');
        if (userRole === 'SUPER_ADMIN') {
          navigate('/master-admin/dashboard');
        } else {
          navigate('/family/tree');
        }
        return;
      }

      // If credentials failed
      const errorMsg =
        json?.error?.message ||
        json?.message ||
        'Invalid Master Admin credentials. Please check your email and password.';
      setErrorMessage(errorMsg);
    } catch {
      // Network or unexpected error
      setErrorMessage('Failed to connect to authentication server. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col justify-center py-12 px-4 sm:px-6 lg:px-8">
      {/* Return to Public Sign In */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md mb-3">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Family Tree Sign In</span>
        </Link>
      </div>

      {/* Brand Header */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md text-center mb-6">
        <div className="w-14 h-14 rounded-2xl bg-indigo-600 text-white mx-auto flex items-center justify-center shadow-md mb-3 ring-4 ring-indigo-100">
          <ShieldAlert className="w-7 h-7" />
        </div>
        <h1 className="text-2xl font-black text-slate-900 tracking-tight">
          Master Admin Portal
        </h1>
        <p className="text-xs text-slate-600 mt-1.5 font-medium">
          Privileged authentication challenge required to unlock master platform controls
        </p>
      </div>

      {/* Login Card */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <Card className="p-6 sm:p-8 shadow-lg border border-slate-200 bg-white rounded-3xl">
          {/* Error Message */}
          {errorMessage && (
            <div
              role="alert"
              className="mb-5 p-3.5 rounded-2xl bg-rose-50 border-2 border-rose-300 text-xs text-rose-900 flex items-start gap-3 shadow-xs animate-in fade-in duration-200"
            >
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-black text-rose-950 text-xs">Authentication Failed</div>
                <div className="mt-0.5 text-rose-800 leading-relaxed font-medium">
                  {errorMessage} Note that passwords are case-sensitive.
                </div>
              </div>
            </div>
          )}

          {/* Credentials Form */}
          <form onSubmit={handleSubmit} className="space-y-4">
            <Input
              label="Master Admin Email *"
              type="email"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setErrorMessage(null);
              }}
              placeholder="Enter Email"
              leftIcon={<Mail className="w-3.5 h-3.5 text-slate-400" />}
              required
            />

            <PasswordInput
              label="Master Admin Password *"
              autoComplete="current-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setErrorMessage(null);
              }}
              placeholder="Enter Password"
              leftIcon={<Lock className="w-3.5 h-3.5 text-slate-400" />}
              required
            />

            <Button
              type="submit"
              className="w-full mt-2 bg-indigo-600 hover:bg-indigo-700 text-white py-2.5 shadow-sm font-bold cursor-pointer"
              isLoading={isLoading}
              rightIcon={<ArrowRight className="w-4 h-4" />}
            >
              Unlock Master Controls
            </Button>
          </form>

          {/* Security Notice */}
          <div className="mt-6 pt-4 border-t border-slate-100 text-center">
            <p className="text-[11px] text-slate-500 font-medium flex items-center justify-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
              <span>Protected Tenant & Multi-Family MongoDB Access</span>
            </p>
          </div>
        </Card>
      </div>
    </div>
  );
};

export default MasterAdminAuthPage;
