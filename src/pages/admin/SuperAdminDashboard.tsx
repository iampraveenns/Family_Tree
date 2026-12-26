import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ShieldAlert,
  Database,
  UserPlus,
  GitFork,
  Trash2,
  Users,
  Search,
  CheckCircle2,
  AlertCircle,
  Clock,
  Sparkles,
  KeyRound,
  Copy,
  Check,
  RefreshCw,
  ShieldCheck,
  Eye,
  Settings,
  Lock,
  Mail,
  Phone,
} from 'lucide-react';
import { Card } from '../../components/ui/Card.tsx';
import { Input } from '../../components/ui/Input.tsx';
import { PasswordInput } from '../../components/ui/PasswordInput.tsx';
import { Button } from '../../components/ui/Button.tsx';
import { Modal } from '../../components/ui/Modal.tsx';
import {
  authenticatedFetch,
  setAuthTokens,
  getAuthToken,
  clearAuthTokens,
  saveMasterAdminSession,
  hasMasterAdminBackupSession,
  restoreMasterAdminSession,
} from '../../utils/api.ts';
import { useToastStore } from '../../stores/useToastStore.ts';
import { useFamilyStore } from '../../stores/useFamilyStore.ts';

export interface CustomerRecord {
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_mobile?: string;
  admin_code: string;
  admin_email: string;
  viewer_login_code: string;
  family_tree_name: string;
  family_tree_id: string;
  created_time: string;
  member_count?: number;
  memory_count?: number;
}

export const SuperAdminDashboard: React.FC = () => {
  const navigate = useNavigate();
  const { success, error: toastError } = useToastStore();

  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  // Form states: dedicated Customer Email, Customer Mobile, and alphanumeric Admin Code (e.g. ADM-1002)
  const [editingCustomerId, setEditingCustomerId] = useState<string | null>(null);
  const [customerIdInput, setCustomerIdInput] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerMobile, setCustomerMobile] = useState('');
  const [adminCode, setAdminCode] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [familyTreeName, setFamilyTreeName] = useState('');
  const [viewerLoginCode, setViewerLoginCode] = useState('');
  const [viewerPassword, setViewerPassword] = useState('');
  const hasInitializedIdsRef = useRef(false);

  // Master Admin Account Settings states
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [superEmailInput, setSuperEmailInput] = useState('superadmin@familyroots.heritage');
  const [superPasswordInput, setSuperPasswordInput] = useState('');
  const [superConfirmPasswordInput, setSuperConfirmPasswordInput] = useState('');
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsSuccess, setSettingsSuccess] = useState<string | null>(null);

  const getNextSequentialCodes = (records: CustomerRecord[]) => {
    const maxNum = records.reduce((max: number, c: CustomerRecord) => {
      const idMatch = c.customer_id?.match(/\d+/);
      const admMatch = c.admin_code?.match(/\d+/);
      const viewMatch = c.viewer_login_code?.match(/\d+/);
      const n1 = idMatch ? parseInt(idMatch[0], 10) : 0;
      const n2 = admMatch ? parseInt(admMatch[0], 10) : 0;
      const n3 = viewMatch ? parseInt(viewMatch[0], 10) : 0;
      return Math.max(max, isNaN(n1) ? 0 : n1, isNaN(n2) ? 0 : n2, isNaN(n3) ? 0 : n3);
    }, 1000);
    const nextNum = maxNum + 1;
    return {
      customerId: `CUST-${nextNum}`,
      adminCode: `ADM-${nextNum}`,
      viewerCode: `VIEW-${nextNum}`,
    };
  };

  const handleUnauthorizedMasterSession = () => {
    clearAuthTokens();
    localStorage.removeItem('familyroots_user_role');
    localStorage.removeItem('familyroots_master_impersonation');
    navigate('/access/masteradmin', { replace: true });
  };

  const fetchSuperAccount = async (): Promise<boolean> => {
    try {
      const res = await authenticatedFetch('/api/super-admin/account');
      if (res.status === 401 || res.status === 403) {
        handleUnauthorizedMasterSession();
        return false;
      }
      const json = await res.json();
      if (res.ok && json.success && json.data?.email) {
        setSuperEmailInput(json.data.email);
      }
      return res.ok;
    } catch {
      return false;
    }
  };

  const handleCustomerIdChange = (val: string) => {
    setCustomerIdInput(val);
    const match = val.match(/\d+/);
    if (match) {
      setAdminCode(`ADM-${match[0]}`);
      setViewerLoginCode(`VIEW-${match[0]}`);
    }
  };

  const fetchCustomers = async (): Promise<boolean> => {
    setIsLoading(true);
    try {
      const res = await authenticatedFetch('/api/super-admin/customers');
      if (res.status === 401 || res.status === 403) {
        handleUnauthorizedMasterSession();
        return false;
      }
      const json = await res.json();
      if (res.ok && json.success && Array.isArray(json.data)) {
        if (json.data.length === 0) {
          const defaultRecord: CustomerRecord = {
            customer_id: 'CUST-1001',
            customer_name: 'Kiran Pattara',
            customer_email: 'admin@pattara.heritage',
            customer_mobile: '',
            admin_code: 'ADM-1001',
            admin_email: 'admin@pattara.heritage',
            viewer_login_code: 'VIEW-1001',
            family_tree_name: 'Pattara Family',
            family_tree_id: 'fam_default_1001',
            created_time: new Date().toISOString(),
            member_count: 5,
            memory_count: 0,
          };
          setCustomers([defaultRecord]);
        } else {
          setCustomers(json.data);
        }

        const currentData = json.data.length > 0 ? json.data : [{ customer_id: 'CUST-1001' } as CustomerRecord];
        // Auto-suggest next customer ID, Admin Code, and Viewer Code on initial load only
        if (!hasInitializedIdsRef.current && !customerIdInput) {
          hasInitializedIdsRef.current = true;
          const nextCodes = getNextSequentialCodes(currentData);
          setCustomerIdInput(nextCodes.customerId);
          setAdminCode(nextCodes.adminCode);
          setViewerLoginCode(nextCodes.viewerCode);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    // If returning from tree impersonation (e.g. via browser Back or header link), restore Master Admin JWT first
    if (hasMasterAdminBackupSession()) {
      restoreMasterAdminSession();
      localStorage.removeItem('familyroots_master_impersonation');
    }

    const role = typeof localStorage !== 'undefined' ? (localStorage.getItem('familyroots_user_role') || '').toUpperCase() : '';
    const token = typeof localStorage !== 'undefined' ? getAuthToken() : null;
    const hasRefresh = typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('familyroots_refresh_token'));
    if (role !== 'SUPER_ADMIN' || (!token && !hasRefresh)) {
      navigate('/access/masteradmin', { replace: true });
      return;
    }

    let active = true;
    (async () => {
      const ok = await fetchCustomers();
      if (active && ok) {
        await fetchSuperAccount();
      }
    })();

    return () => {
      active = false;
    };
  }, [navigate]);

  const handleOpenSettings = () => {
    setSettingsError(null);
    setSettingsSuccess(null);
    setSuperPasswordInput('');
    setSuperConfirmPasswordInput('');
    fetchSuperAccount();
    setIsSettingsModalOpen(true);
  };

  const handleSaveAccountSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSettingsError(null);
    setSettingsSuccess(null);

    if (!superEmailInput.trim()) {
      setSettingsError('Master Admin email address is required.');
      return;
    }

    if (superPasswordInput && superPasswordInput.length < 4) {
      setSettingsError('Master Admin password must be at least 4 characters long.');
      return;
    }

    if (superPasswordInput && superPasswordInput !== superConfirmPasswordInput) {
      setSettingsError('New passwords do not match.');
      return;
    }

    setIsSavingSettings(true);
    try {
      const res = await authenticatedFetch('/api/super-admin/account', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: superEmailInput.trim().toLowerCase(),
          password: superPasswordInput.trim() || undefined,
        }),
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error?.message || json.message || 'Failed to update credentials');
      }

      setSettingsSuccess('Master Admin credentials updated successfully and persisted in SQL database.');
      success('Master Admin credentials updated successfully in SQL database.', 'Credentials Saved');

      setTimeout(() => {
        setIsSettingsModalOpen(false);
        setSuperPasswordInput('');
        setSuperConfirmPasswordInput('');
        setSettingsSuccess(null);
      }, 1200);
    } catch (err: any) {
      setSettingsError(err?.message || 'Failed to update credentials.');
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleViewFamilyTree = async (cust: CustomerRecord) => {
    try {
      setIsSubmitting(true);
      const res = await authenticatedFetch('/api/super-admin/impersonate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerId: cust.customer_id,
          familyTreeId: cust.family_tree_id,
        }),
      });

      const json = await res.json();
      if (res.ok && json.success && json.data?.accessToken) {
        const effectiveFamilyId =
          json.data?.familyTreeId ||
          json.data?.customer?.family_tree_id ||
          cust.family_tree_id;

        // Preserve the Master Admin JWT & refresh token before switching into impersonated Customer Admin session
        saveMasterAdminSession();
        setAuthTokens(json.data.accessToken, json.data.refreshToken);
        localStorage.setItem(
          'familyroots_master_impersonation',
          JSON.stringify({
            isImpersonating: true,
            customerId: cust.customer_id,
            customerName: cust.customer_name,
            familyTreeName: cust.family_tree_name,
            familyTreeId: effectiveFamilyId,
          })
        );

        if (effectiveFamilyId) {
          await useFamilyStore.getState().setActiveFamilyId(effectiveFamilyId);
        }
        await useFamilyStore.getState().fetchFamilyTree();

        success(`Entering ${cust.family_tree_name} tree view as Master Admin...`, 'Tree Loaded');
        navigate('/family/tree');
      } else {
        toastError(json?.error?.message || json?.message || 'Failed to authenticate into family tree.');
      }
    } catch (err: any) {
      toastError(err?.message || 'Error authenticating into family tree.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSelectCustomer = (cust: CustomerRecord) => {
    hasInitializedIdsRef.current = true;
    setEditingCustomerId(cust.customer_id);
    setCustomerIdInput(cust.customer_id);
    setFamilyTreeName(cust.family_tree_name || '');
    setCustomerName(cust.customer_name || '');
    setCustomerEmail(cust.customer_email || cust.admin_email || '');
    setCustomerMobile(cust.customer_mobile || '');
    setAdminCode(
      cust.admin_code ||
        (cust.customer_id.startsWith('CUST-') ? `ADM-${cust.customer_id.slice(5)}` : 'ADM-1001')
    );
    setViewerLoginCode(cust.viewer_login_code || '');
    setAdminPassword('');
    setViewerPassword('');
    setFormError(null);
    setFormSuccess(null);
  };

  const handleNewCustomer = () => {
    hasInitializedIdsRef.current = true;
    const nextCodes = getNextSequentialCodes(customers);
    setEditingCustomerId(null);
    setCustomerIdInput(nextCodes.customerId);
    setAdminCode(nextCodes.adminCode);
    setViewerLoginCode(nextCodes.viewerCode);
    setFamilyTreeName('');
    setCustomerName('');
    setCustomerEmail('');
    setCustomerMobile('');
    setAdminPassword('');
    setViewerPassword('');
    setFormError(null);
    setFormSuccess(null);
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    const cleanMobile = customerMobile.trim();
    const cleanAdminPassword = adminPassword.trim();
    const cleanViewerPassword = viewerPassword.trim();

    if (!editingCustomerId) {
      if (!cleanMobile) {
        setFormError('Customer Mobile Number is required.');
        return;
      }

      if (!cleanAdminPassword) {
        setFormError('Admin Password is required.');
        return;
      }

      if (!cleanViewerPassword) {
        setFormError('Viewer Password is required.');
        return;
      }
    }

    setIsSubmitting(true);

    try {
      if (editingCustomerId) {
        const res = await authenticatedFetch(`/api/super-admin/customers/${encodeURIComponent(editingCustomerId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer_name: customerName.trim(),
            customer_email: customerEmail.trim().toLowerCase(),
            customer_mobile: cleanMobile,
            admin_code: adminCode.trim().toUpperCase() || undefined,
            admin_password: cleanAdminPassword || undefined,
            viewer_login_code: viewerLoginCode.trim().toUpperCase() || undefined,
            viewer_password: cleanViewerPassword || undefined,
            family_tree_name: familyTreeName.trim(),
          }),
        });

        const json = await res.json();
        if (!res.ok || !json.success) {
          throw new Error(json.error?.message || json.message || 'Failed to update customer');
        }

        const updatedRecord: CustomerRecord = json.data;
        setCustomers((prev) =>
          prev.map((c) => (c.customer_id === updatedRecord.customer_id ? updatedRecord : c))
        );

        setFormSuccess(
          `Customer "${updatedRecord.customer_name}" (${updatedRecord.customer_id}) updated successfully in SQL database.`
        );
        success('Customer record updated in SQL database.');

        // Retain updated values in the form until "+ New" is clicked
        hasInitializedIdsRef.current = true;
        setCustomerIdInput(updatedRecord.customer_id);
        setFamilyTreeName(updatedRecord.family_tree_name);
        setCustomerName(updatedRecord.customer_name);
        setCustomerEmail(updatedRecord.customer_email || customerEmail.trim().toLowerCase());
        setCustomerMobile(updatedRecord.customer_mobile ?? cleanMobile);
        setAdminCode(updatedRecord.admin_code || adminCode.trim().toUpperCase());
        setViewerLoginCode(updatedRecord.viewer_login_code);
        setAdminPassword(cleanAdminPassword);
        setViewerPassword(cleanViewerPassword);
      } else {
        const res = await authenticatedFetch('/api/super-admin/customers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer_id: customerIdInput.trim() || undefined,
            customer_name: customerName.trim(),
            customer_email: customerEmail.trim().toLowerCase(),
            customer_mobile: cleanMobile,
            admin_code: adminCode.trim().toUpperCase() || undefined,
            admin_password: cleanAdminPassword,
            viewer_login_code: viewerLoginCode.trim() || undefined,
            viewer_password: cleanViewerPassword,
            family_tree_name: familyTreeName.trim(),
          }),
        });

        const json = await res.json();
        if (!res.ok || !json.success) {
          throw new Error(json.error?.message || json.message || 'Failed to create customer');
        }

        const newRecord: CustomerRecord = json.data;
        // Live state update: Immediately insert new record into table without reloading
        setCustomers((prev) => [newRecord, ...prev]);

        setFormSuccess(
          `Customer "${newRecord.customer_name}" and Family Tree "${newRecord.family_tree_name}" registered successfully into SQL database with Admin Code ${newRecord.admin_code || adminCode} and Viewer Code ${newRecord.viewer_login_code}!`
        );
        success('Customer record inserted into SQL database.');

        // Retain last added customer values in the form fields until "+ New" is clicked
        hasInitializedIdsRef.current = true;
        setEditingCustomerId(newRecord.customer_id);
        setCustomerIdInput(newRecord.customer_id);
        setFamilyTreeName(newRecord.family_tree_name);
        setCustomerName(newRecord.customer_name);
        setCustomerEmail(newRecord.customer_email || customerEmail.trim().toLowerCase());
        setCustomerMobile(newRecord.customer_mobile || cleanMobile);
        setAdminCode(newRecord.admin_code || adminCode.trim().toUpperCase());
        setAdminPassword(cleanAdminPassword);
        setViewerLoginCode(newRecord.viewer_login_code);
        setViewerPassword(cleanViewerPassword);
      }
    } catch (err: any) {
      setFormError(err.message || 'An error occurred saving customer.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteCustomer = async (id: string, name: string) => {
    if (!window.confirm(`Are you sure you want to delete customer ${id} (${name}) from the SQL database?`)) {
      return;
    }

    try {
      const res = await authenticatedFetch(`/api/super-admin/customers/${id}`, {
        method: 'DELETE',
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const remaining = customers.filter((c) => c.customer_id !== id);
        setCustomers(remaining);
        if (editingCustomerId === id) {
          setEditingCustomerId(null);
          const nextCodes = getNextSequentialCodes(remaining);
          setCustomerIdInput(nextCodes.customerId);
          setAdminCode(nextCodes.adminCode);
          setViewerLoginCode(nextCodes.viewerCode);
          setFamilyTreeName('');
          setCustomerName('');
          setCustomerEmail('');
          setCustomerMobile('');
          setAdminPassword('');
          setViewerPassword('');
        }
        success(`Customer ${id} removed from SQL database.`);
      } else {
        toastError(json.error?.message || 'Failed to delete customer record.');
      }
    } catch {
      toastError('Network error deleting customer.');
    }
  };

  const handleCopyCredentials = (c: CustomerRecord) => {
    const mobilePart = c.customer_mobile ? ` | Mobile: ${c.customer_mobile}` : '';
    const text = `Customer: ${c.customer_name} (${c.customer_email || c.admin_email}${mobilePart}) | Admin Code: ${c.admin_code || 'ADM-1001'} | Viewer Code: ${c.viewer_login_code} | Tree: ${c.family_tree_name}`;
    navigator.clipboard.writeText(text);
    setCopiedId(c.customer_id);
    setTimeout(() => setCopiedId(null), 2500);
  };

  const filteredCustomers = customers.filter(
    (c) =>
      c.customer_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.customer_id.toLowerCase().includes(searchQuery.toLowerCase()) ||
      (c.customer_email && c.customer_email.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (c.customer_mobile && c.customer_mobile.toLowerCase().includes(searchQuery.toLowerCase())) ||
      (c.admin_code && c.admin_code.toLowerCase().includes(searchQuery.toLowerCase())) ||
      c.admin_email.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.family_tree_name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  return (
    <div className="h-full w-full overflow-y-auto bg-[#F8FAFC] p-4 sm:p-6 lg:p-8">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Top Header Banner */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-[#E2E8F0]">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shadow-md">
                <ShieldAlert className="w-5 h-5 text-white" />
              </div>
              <div>
                <h1 className="text-2xl font-black text-[#0F172A] tracking-tight">
                  Master Admin Application Dashboard
                </h1>
                <p className="text-xs text-slate-700 font-medium">
                  Centralized Customer Provisioning, Family Tree Administration & Database Management
                </p>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {/* SQL Database Status Pill */}
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-300 text-xs text-emerald-900 shadow-2xs font-bold">
              <Database className="w-3.5 h-3.5 text-emerald-600" />
              <span>SQL Database: Connected (customers_family_trees)</span>
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            </div>

            <Button
              size="sm"
              variant="outline"
              onClick={handleOpenSettings}
              leftIcon={<Settings className="w-3.5 h-3.5 text-indigo-600" />}
              className="border-indigo-300 text-indigo-900 hover:bg-indigo-50 font-bold"
            >
              Account Settings
            </Button>

            <Button
              size="sm"
              variant="outline"
              onClick={fetchCustomers}
              leftIcon={<RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />}
              className="border-slate-300 text-slate-800 hover:bg-slate-50 font-bold"
            >
              Refresh
            </Button>
          </div>
        </div>

        {/* Quick Stats Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Card className="p-4 bg-white border border-[#CBD5E1] rounded-2xl shadow-xs">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[11px] font-black text-slate-800 uppercase tracking-wider">Total Customers</div>
                <div className="text-2xl font-black text-[#0F172A] mt-1">{customers.length}</div>
              </div>
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-[#2563EB] flex items-center justify-center">
                <Users className="w-5 h-5" />
              </div>
            </div>
          </Card>

          <Card className="p-4 bg-white border border-[#CBD5E1] rounded-2xl shadow-xs">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[11px] font-black text-slate-800 uppercase tracking-wider">Family Trees</div>
                <div className="text-2xl font-black text-[#0F172A] mt-1">{customers.length}</div>
              </div>
              <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
                <GitFork className="w-5 h-5" />
              </div>
            </div>
          </Card>

          <Card className="p-4 bg-white border border-[#CBD5E1] rounded-2xl shadow-xs">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[11px] font-black text-slate-800 uppercase tracking-wider">Total Relatives</div>
                <div className="text-2xl font-black text-[#0F172A] mt-1">
                  {customers.reduce((sum, c) => sum + (c.member_count || 0), 0)}
                </div>
              </div>
              <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
                <Sparkles className="w-5 h-5" />
              </div>
            </div>
          </Card>
        </div>

        {/* Synchronized 2-Section Layout: Section 1 (Form) + Section 2 (Live Table) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* SECTION 1: Create Customer / Family Tree Form */}
          <div className="lg:col-span-5">
            <Card className="p-5 sm:p-6 bg-white border border-[#CBD5E1] shadow-md rounded-3xl sticky top-4">
              <div className="flex items-center justify-between gap-2 pb-4 mb-4 border-b border-[#F1F5F9]">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-blue-50 text-[#2563EB] flex items-center justify-center">
                    <UserPlus className="w-4 h-4" />
                  </div>
                  <div>
                    <h2 className="text-sm font-black text-[#0F172A]">
                      {editingCustomerId ? `Edit Customer (${editingCustomerId})` : 'Create Customer / Family Tree'}
                    </h2>
                    <p className="text-[11px] text-slate-600 font-medium">
                      {editingCustomerId
                        ? 'Update existing SQL record or click "+ New" for next sequential entry'
                        : 'Insert record into SQL database & provision tree'}
                    </p>
                  </div>
                </div>
              </div>

              {formError && (
                <div className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}

              {formSuccess && (
                <div className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <span>{formSuccess}</span>
                </div>
              )}

              <form onSubmit={handleCreateCustomer} className="space-y-3.5 text-xs">
                {/* 1. Customer ID & Family Tree Name */}
                <div className="grid grid-cols-2 gap-3">
                  <Input
                    label="1. Customer ID *"
                    value={customerIdInput}
                    onChange={(e) => handleCustomerIdChange(e.target.value)}
                    placeholder="e.g. CUST-1003"
                    readOnly={!!editingCustomerId}
                    className={editingCustomerId ? 'bg-slate-50 text-slate-600' : ''}
                    required
                  />
                  <Input
                    label="2. Family Tree Name *"
                    value={familyTreeName}
                    onChange={(e) => setFamilyTreeName(e.target.value)}
                    placeholder="e.g. Sharma Family Heritage"
                    required
                  />
                </div>

                {/* 2. Customer Name */}
                <Input
                  label="3. Customer Name *"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="e.g. Vikram Sharma"
                  required
                />

                {/* 3. Customer Email - Dedicated customer contact field */}
                <Input
                  label="4. Customer Email *"
                  type="email"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  placeholder="e.g. vikram.sharma@gmail.com"
                  leftIcon={<Mail className="w-3.5 h-3.5 text-slate-400" />}
                  required
                />

                {/* 4. Customer Mobile Number */}
                <Input
                  label={editingCustomerId ? '5. Customer Mobile Number' : '5. Customer Mobile Number *'}
                  type="tel"
                  value={customerMobile}
                  onChange={(e) => setCustomerMobile(e.target.value)}
                  placeholder="e.g. +91 98765 43210"
                  leftIcon={<Phone className="w-3.5 h-3.5 text-slate-400" />}
                  required={!editingCustomerId}
                />

                {/* Admin Credentials Group - Alphanumeric Admin Code like ADM-1002 */}
                <div className="p-3 rounded-2xl bg-indigo-50/50 border border-indigo-200/80 space-y-3">
                  <div className="text-[11px] font-bold text-indigo-900 flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Admin Credentials (Full Tree CRUD)</span>
                  </div>
                  {/* Admin Code */}
                  <Input
                    label="6. Admin Code *"
                    type="text"
                    value={adminCode}
                    onChange={(e) => setAdminCode(e.target.value.toUpperCase())}
                    placeholder="e.g. ADM-1003"
                    leftIcon={<ShieldCheck className="w-3.5 h-3.5 text-indigo-500" />}
                    required
                  />
                  {/* Admin Password */}
                  <PasswordInput
                    label={editingCustomerId ? '7. Admin Password (leave blank to keep current)' : '7. Admin Password *'}
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    placeholder="Set Admin Password"
                    leftIcon={<Lock className="w-3.5 h-3.5 text-indigo-400" />}
                    resetKey={editingCustomerId}
                    showLabel="Show admin password"
                    hideLabel="Hide admin password"
                    required={!editingCustomerId}
                  />
                </div>

                {/* Viewer Credentials Group */}
                <div className="p-3 rounded-2xl bg-sky-50/50 border border-sky-200/80 space-y-3">
                  <div className="text-[11px] font-bold text-sky-900 flex items-center gap-1.5">
                    <Eye className="w-3.5 h-3.5 text-sky-600" />
                    <span>Viewer Shared Credentials (Read-Only Tree + Memories)</span>
                  </div>
                  {/* Viewer Login Code */}
                  <Input
                    label="8. Viewer Login Code *"
                    value={viewerLoginCode}
                    onChange={(e) => setViewerLoginCode(e.target.value.toUpperCase())}
                    placeholder="e.g. VIEW-1003"
                    leftIcon={<Eye className="w-3.5 h-3.5 text-sky-500" />}
                    required
                  />
                  {/* Viewer Password */}
                  <PasswordInput
                    label={editingCustomerId ? '9. Viewer Password (leave blank to keep current)' : '9. Viewer Password *'}
                    value={viewerPassword}
                    onChange={(e) => setViewerPassword(e.target.value)}
                    placeholder="Set Viewer Password"
                    leftIcon={<Lock className="w-3.5 h-3.5 text-sky-400" />}
                    resetKey={editingCustomerId}
                    showLabel="Show viewer password"
                    hideLabel="Hide viewer password"
                    required={!editingCustomerId}
                  />
                </div>

                <div className="flex items-center gap-2.5 mt-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleNewCustomer}
                    disabled={isSubmitting}
                    className="shrink-0 border-slate-300 text-slate-800 hover:bg-slate-100 py-2.5 px-4 font-bold cursor-pointer"
                  >
                    + New
                  </Button>
                  <Button
                    type="submit"
                    isLoading={isSubmitting}
                    className="flex-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white py-2.5 font-bold shadow-xs cursor-pointer"
                  >
                    {editingCustomerId ? 'Update Customer Record' : 'Insert Record & Provision Tree'}
                  </Button>
                </div>
              </form>
            </Card>
          </div>

          {/* SECTION 2: Live Customer & Family Tree Table */}
          <div className="lg:col-span-7">
            <Card className="bg-white border border-[#CBD5E1] shadow-md rounded-3xl overflow-hidden flex flex-col h-full">
              {/* Table Header with Search */}
              <div className="p-4 sm:p-5 border-b border-[#F1F5F9] flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-50/70">
                <div>
                  <h2 className="text-sm font-black text-[#0F172A] flex items-center gap-2">
                    <Database className="w-4 h-4 text-[#2563EB]" />
                    <span>Live Customer & Family Tree Table</span>
                  </h2>
                  <p className="text-[11px] text-slate-600 font-medium">Live records from SQL table: `customers_family_trees`</p>
                </div>

                <div className="relative w-full sm:w-64">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-500" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search customers or trees..."
                    className="w-full pl-8 pr-3 py-1.5 text-xs rounded-xl border border-[#CBD5E1] bg-white text-slate-900 placeholder-slate-400 font-medium focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 shadow-2xs"
                  />
                </div>
              </div>

              {/* Table Body */}
              <div className="overflow-x-auto flex-1">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#CBD5E1] bg-slate-100 text-[11px] font-black text-slate-900 uppercase tracking-wider">
                      <th className="py-3 px-3.5">Customer ID</th>
                      <th className="py-3 px-3.5">Customer & Email</th>
                      <th className="py-3 px-3.5">Mobile Number</th>
                      <th className="py-3 px-3.5">Admin Code</th>
                      <th className="py-3 px-3.5">Viewer Code</th>
                      <th className="py-3 px-3.5">Family Tree</th>
                      <th className="py-3 px-3.5">Created</th>
                      <th className="py-3 px-3.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {isLoading ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-400">
                          <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-blue-500" />
                          <span>Querying SQL database records...</span>
                        </td>
                      </tr>
                    ) : filteredCustomers.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-400">
                          No customer records found matching your filter.
                        </td>
                      </tr>
                    ) : (
                      filteredCustomers.map((cust) => {
                        const isSelected = editingCustomerId === cust.customer_id;
                        return (
                          <tr
                            key={cust.customer_id}
                            onClick={() => handleSelectCustomer(cust)}
                            title="Click row to load record into form"
                            className={`transition-colors cursor-pointer ${
                              isSelected ? 'bg-blue-50/80' : 'hover:bg-blue-50/30'
                            }`}
                          >
                            <td className="py-3 px-3.5 font-mono font-bold text-slate-900 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded-lg border ${
                                  isSelected
                                    ? 'bg-blue-600 border-blue-700 text-white'
                                    : 'bg-blue-50 border-blue-200 text-[#2563EB]'
                                }`}
                              >
                                {cust.customer_id}
                              </span>
                            </td>
                            <td className="py-3 px-3.5">
                              <div className="font-bold text-[#0F172A]">{cust.customer_name}</div>
                              <div className="text-[11px] text-slate-700 truncate flex items-center gap-1 mt-0.5 font-medium">
                                <Mail className="w-3 h-3 text-slate-500 shrink-0" />
                                <span>{cust.customer_email || cust.admin_email}</span>
                              </div>
                            </td>
                            <td className="py-3 px-3.5 whitespace-nowrap">
                              {cust.customer_mobile ? (
                                <div className="text-[11px] text-slate-800 flex items-center gap-1 font-semibold">
                                  <Phone className="w-3 h-3 text-slate-500 shrink-0" />
                                  <span>{cust.customer_mobile}</span>
                                </div>
                              ) : (
                                <span className="text-[11px] text-slate-400 font-medium">—</span>
                              )}
                            </td>
                            <td className="py-3 px-3.5 font-mono text-[11px] whitespace-nowrap">
                              <span className="px-2 py-0.5 rounded-md bg-indigo-50 border border-indigo-300 text-indigo-900 font-bold">
                                {cust.admin_code || (cust.customer_id.startsWith('CUST-') ? `ADM-${cust.customer_id.slice(5)}` : 'ADM-1001')}
                              </span>
                            </td>
                            <td className="py-3 px-3.5 font-mono text-[11px] text-slate-800 whitespace-nowrap">
                              <span className="px-1.5 py-0.5 rounded-md bg-sky-50 border border-sky-300 text-sky-900 font-bold">
                                {cust.viewer_login_code}
                              </span>
                            </td>
                            <td className="py-3 px-3.5">
                              <div className="font-bold text-slate-900 flex items-center gap-1.5">
                                <GitFork className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                                <span className="truncate">{cust.family_tree_name}</span>
                              </div>
                              <div className="text-[11px] text-slate-600 mt-0.5 font-medium">
                                {cust.member_count ?? 0} {cust.member_count === 1 ? 'relative' : 'relatives'}
                              </div>
                            </td>
                            <td className="py-3 px-3.5 text-slate-700 whitespace-nowrap text-[11px] font-medium">
                              <div className="flex items-center gap-1">
                                <Clock className="w-3 h-3 text-slate-500" />
                                <span>{new Date(cust.created_time).toLocaleDateString()}</span>
                              </div>
                            </td>
                            <td className="py-3 px-3.5 text-right whitespace-nowrap">
                              <div className="flex items-center justify-end gap-1.5">
                                {/* View Family Tree Button */}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleViewFamilyTree(cust);
                                  }}
                                  title="Inspect and view this family tree instance as Master Admin"
                                  className="px-2.5 py-1.5 rounded-lg bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-semibold text-xs flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer"
                                >
                                  <GitFork className="w-3.5 h-3.5 text-white" />
                                  <span>View Tree</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleCopyCredentials(cust);
                                  }}
                                  title="Copy Credentials"
                                  className="p-1.5 rounded-lg text-slate-700 hover:text-emerald-700 hover:bg-emerald-50 border border-slate-300 transition-colors cursor-pointer"
                                >
                                  {copiedId === cust.customer_id ? (
                                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                                  ) : (
                                    <Copy className="w-3.5 h-3.5" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteCustomer(cust.customer_id, cust.customer_name);
                                  }}
                                  title="Delete Customer Record from SQL Database"
                                  className="p-1.5 rounded-lg text-slate-600 hover:text-red-700 hover:bg-red-50 border border-slate-300 transition-colors cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        </div>

        {/* Master Admin Account Settings Modal */}
        <Modal
          isOpen={isSettingsModalOpen}
          onClose={() => {
            if (!isSavingSettings) {
              setIsSettingsModalOpen(false);
              setSettingsError(null);
              setSettingsSuccess(null);
            }
          }}
          title="Master Admin Account Settings"
          description="Update your Master Admin login credentials. New credentials will be immediately persisted in the SQL database for subsequent logins."
          maxWidth="md"
        >
          <form onSubmit={handleSaveAccountSettings} className="space-y-4">
            {settingsError && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span>{settingsError}</span>
              </div>
            )}

            {settingsSuccess && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>{settingsSuccess}</span>
              </div>
            )}

            <Input
              label="Master Admin Email *"
              type="email"
              value={superEmailInput}
              onChange={(e) => setSuperEmailInput(e.target.value)}
              placeholder="e.g. superadmin@familyroots.heritage"
              leftIcon={<Mail className="w-3.5 h-3.5 text-slate-400" />}
              required
            />

            <div className="pt-1">
              <PasswordInput
                label="New Master Admin Password (leave blank to keep current)"
                value={superPasswordInput}
                onChange={(e) => setSuperPasswordInput(e.target.value)}
                placeholder="Enter new master password (min 4 characters)"
                leftIcon={<Lock className="w-3.5 h-3.5 text-slate-400" />}
                resetKey={isSettingsModalOpen}
                showLabel="Show new password"
                hideLabel="Hide new password"
              />
            </div>

            {superPasswordInput.trim().length > 0 && (
              <PasswordInput
                label="Confirm New Password *"
                value={superConfirmPasswordInput}
                onChange={(e) => setSuperConfirmPasswordInput(e.target.value)}
                placeholder="Re-type new password"
                leftIcon={<Lock className="w-3.5 h-3.5 text-slate-400" />}
                resetKey={isSettingsModalOpen}
                showLabel="Show confirm password"
                hideLabel="Hide confirm password"
                required={superPasswordInput.trim().length > 0}
              />
            )}

            <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-100 text-[11px] text-indigo-900 leading-relaxed">
              <strong>Persistence note:</strong> Credential changes are written to the SQLite <code>super_admin_credentials</code> table and synced directly with your authentication session.
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#E2E8F0]">
              <button
                type="button"
                onClick={() => setIsSettingsModalOpen(false)}
                disabled={isSavingSettings}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <Button
                type="submit"
                isLoading={isSavingSettings}
                className="bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs font-semibold"
                leftIcon={<KeyRound className="w-3.5 h-3.5" />}
              >
                Save Credentials
              </Button>
            </div>
          </form>
        </Modal>
      </div>
    </div>
  );
};

export default SuperAdminDashboard;
