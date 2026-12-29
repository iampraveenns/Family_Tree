import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  GitFork,
  Lock,
  ArrowRight,
  AlertCircle,
  KeyRound,
} from 'lucide-react';
import { Card } from '../../components/ui/Card.tsx';
import { Input } from '../../components/ui/Input.tsx';
import { PasswordInput } from '../../components/ui/PasswordInput.tsx';
import { Button } from '../../components/ui/Button.tsx';
import { setAuthTokens, clearMasterAdminBackupSession } from '../../utils/api.ts';
import { apiUrl } from '../../utils/apiConfig.ts';
import { useFamilyStore } from '../../stores/useFamilyStore.ts';
import { useCollaborationStore } from '../../stores/useCollaborationStore.ts';

export const RegisterPage: React.FC = () => {
  const navigate = useNavigate();

  // Unified single login form state
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [hasAuthError, setHasAuthError] = useState(false);

  const handleIdentifierChange = (val: string) => {
    setIdentifier(val);
    if (errorMessage || hasAuthError) {
      setErrorMessage(null);
      setHasAuthError(false);
    }
  };

  const handlePasswordChange = (val: string) => {
    setPassword(val);
    if (errorMessage || hasAuthError) {
      setErrorMessage(null);
      setHasAuthError(false);
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMessage(null);
    setHasAuthError(false);

    const cleanIdentifier = identifier.trim();
    const cleanPassword = password.trim();

    const isMasterAdminTarget =
      cleanIdentifier.toLowerCase() === 'superadmin@familyroots.heritage' ||
      cleanIdentifier.toLowerCase() === 'superadmin' ||
      cleanIdentifier.toLowerCase() === 'masteradmin@familyroots.heritage' ||
      cleanIdentifier.toLowerCase() === 'masteradmin' ||
      cleanIdentifier.toLowerCase() === 'master';

    if (isMasterAdminTarget) {
      if (!cleanPassword) {
        setIsLoading(false);
        navigate('/access/masteradmin');
        return;
      }
      try {
        const masterRes = await fetch(apiUrl('/api/access/masteradmin'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ email: cleanIdentifier, password: cleanPassword }),
        });
        const masterJson = await masterRes.json().catch(() => null);
        if (masterRes.ok && masterJson?.success && masterJson?.data?.accessToken) {
          clearMasterAdminBackupSession();
          setAuthTokens(masterJson.data.accessToken, masterJson.data.refreshToken);
          localStorage.setItem('familyroots_user_role', 'SUPER_ADMIN');
          localStorage.removeItem('familyroots_master_impersonation');
          navigate('/master-admin/dashboard');
          return;
        }
        setErrorMessage(
          masterJson?.error?.message ||
            masterJson?.message ||
            'Invalid Master Admin credentials. Please sign in through the Master Admin Portal.'
        );
        setHasAuthError(true);
      } catch {
        setErrorMessage('Failed to connect to authentication server.');
        setHasAuthError(true);
      } finally {
        setIsLoading(false);
      }
      return;
    }

    if (!cleanIdentifier || !cleanPassword) {
      setErrorMessage('Please enter both your Login Code and Password.');
      setHasAuthError(true);
      setIsLoading(false);
      return;
    }

    // Code-Only Authentication Enforcement:
    // Email login is completely removed and disabled for Admins and Viewers
    if (cleanIdentifier.includes('@')) {
      setErrorMessage(
        'Email login is disabled. Please sign in using your Admin Code (e.g. ADM-1001) or Viewer Code (e.g. VIEW-1001).'
      );
      setHasAuthError(true);
      setIsLoading(false);
      return;
    }

    try {
      const res = await fetch(apiUrl('/api/auth/login'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          email: cleanIdentifier,
          password: cleanPassword,
        }),
      });

      const json = await res.json().catch(() => null);

      if (res.ok && json?.success && json?.data?.accessToken) {
        clearMasterAdminBackupSession();
        localStorage.removeItem('familyroots_master_impersonation');
        setAuthTokens(json.data.accessToken, json.data.refreshToken);
        const userRole = json.data.user?.role;
        if (userRole) {
          localStorage.setItem('familyroots_user_role', userRole);
        }

        if (userRole === 'SUPER_ADMIN') {
          navigate('/master-admin/dashboard');
          return;
        }

        // Fetch dynamic family tree for the authenticated user account
        if (json.data.user?.familyTreeId) {
          await useFamilyStore.getState().setActiveFamilyId(json.data.user.familyTreeId);
        }
        await useFamilyStore.getState().fetchFamilyTree();
        const currentFam = useFamilyStore.getState().currentFamily;
        if (currentFam?.id) {
          await useCollaborationStore.getState().fetchPermissions(currentFam.id);
        }

        navigate('/family/tree');
      } else {
        const defaultErr =
          'Invalid login code or password. Please verify your credentials and try again.';
        setErrorMessage(json?.error?.message || json?.message || defaultErr);
        setHasAuthError(true);
      }
    } catch {
      setErrorMessage('Unable to connect to the authentication server. Please try again.');
      setHasAuthError(true);
    } finally {
      setIsLoading(false);
    }
  };



  return (
    <div className="min-h-screen bg-[#F8FAFC] flex flex-col justify-center py-10 px-4 sm:px-6 lg:px-8">
      {/* Brand Header */}
      <div className="sm:mx-auto sm:w-full sm:max-w-md text-center mb-6">
        <div className="w-14 h-14 rounded-2xl bg-[#2563EB] text-white mx-auto flex items-center justify-center shadow-md mb-3 ring-4 ring-blue-100">
          <GitFork className="w-7 h-7" />
        </div>
        <h1 className="text-3xl font-extrabold text-[#0F172A] tracking-tight">
          FamilyTree
        </h1>
        <p className="text-sm text-slate-700 mt-1.5 font-medium">
          Preserve, explore, and cherish your family heritage
        </p>
      </div>

      <div className="sm:mx-auto sm:w-full sm:max-w-md">
        <Card className="p-6 sm:p-8 shadow-lg border border-[#CBD5E1] bg-white rounded-3xl">
          {/* Clean Welcome Header - Distinct Heading & Subheading */}
          <div className="mb-6 text-center">
            <h2 className="text-2xl font-black text-[#0F172A] tracking-tight">
              Welcome to Family Tree
            </h2>
            <div className="text-base font-bold text-[#2563EB] mt-1">
              Sign In
            </div>
            <p className="text-xs text-slate-700 mt-1.5 font-medium">
              Enter your credentials below to access your family tree
            </p>
          </div>

          {/* Prominent Visual Feedback Banner */}
          {errorMessage && (
            <div
              role="alert"
              className="mb-5 p-3.5 rounded-2xl bg-rose-50 border-2 border-rose-300 text-xs text-rose-900 flex items-start gap-3 shadow-xs animate-in fade-in slide-in-from-top-1 duration-200"
            >
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-black text-rose-950 text-xs">Sign In Failed</div>
                <div className="mt-0.5 text-rose-800 leading-relaxed font-medium">{errorMessage}</div>
              </div>
            </div>
          )}

          {/* Unified Single Login Form */}
          <form onSubmit={handleLoginSubmit} className="space-y-4">
            <Input
              label="Login Code"
              type="text"
              value={identifier}
              onChange={(e) => handleIdentifierChange(e.target.value)}
              placeholder="Enter Your Code"
              leftIcon={<KeyRound className="w-3.5 h-3.5 text-slate-400" />}
              required
            />

            <PasswordInput
              label="Password"
              value={password}
              onChange={(e) => handlePasswordChange(e.target.value)}
              placeholder="Enter your password"
              leftIcon={<Lock className="w-3.5 h-3.5 text-slate-400" />}
              required
            />

            <Button
              type="submit"
              className="w-full mt-2 bg-[#2563EB] hover:bg-[#1D4ED8] text-white py-2.5 shadow-sm font-bold cursor-pointer"
              isLoading={isLoading}
              rightIcon={<ArrowRight className="w-4 h-4" />}
            >
              Sign In
            </Button>
          </form>
        </Card>
      </div>
    </div>
  );
};
