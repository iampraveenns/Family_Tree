import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { PasswordInput } from '../src/components/ui/PasswordInput.tsx';
import { RegisterPage } from '../src/pages/public/RegisterPage.tsx';
import { MasterAdminAuthPage } from '../src/pages/admin/MasterAdminAuthPage.tsx';
import { AdminAccessModal } from '../src/components/genealogy/AdminAccessModal.tsx';
import { SuperAdminDashboard } from '../src/pages/admin/SuperAdminDashboard.tsx';

describe('Password & Confirm Password Visibility Toggles', () => {
  beforeEach(() => {
    // Provide minimal localStorage shim for SSR renders of pages reading role/tokens
    if (typeof globalThis.localStorage === 'undefined') {
      const store = new Map<string, string>();
      (globalThis as any).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      };
    }
  });

  it('PasswordInput defaults to type="password", includes pr-10 spacing, and renders accessible toggle button', () => {
    const html = renderToString(
      <PasswordInput label="Password" value="secret" onChange={() => {}} />
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('pr-10');
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Show password"');
    expect(html).toContain('aria-pressed="false"');

    const confirmHtml = renderToString(
      <PasswordInput label="Confirm Password" value="secret" onChange={() => {}} />
    );
    expect(confirmHtml).toContain('aria-label="Show confirm password"');
  });

  it('RegisterPage (Sign In) renders password input with Show password toggle', () => {
    const html = renderToString(
      <MemoryRouter>
        <RegisterPage />
      </MemoryRouter>
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('aria-label="Show password"');
    expect(html).toContain('type="button"');
  });

  it('MasterAdminAuthPage renders Master Admin password input with Show password toggle', () => {
    const html = renderToString(
      <MemoryRouter>
        <MasterAdminAuthPage />
      </MemoryRouter>
    );
    expect(html).toContain('Master Admin Password *');
    expect(html).toContain('type="password"');
    expect(html).toContain('aria-label="Show password"');
  });

  it('AdminAccessModal renders 5 independent password/confirm-password toggles', () => {
    const html = renderToString(
      <AdminAccessModal isOpen={true} onClose={() => {}} familyTreeId="fam-1" />
    );
    expect(html).toContain('aria-label="Show current password"');
    expect(html).toContain('aria-label="Show new admin password"');
    expect(html).toContain('aria-label="Show confirm admin password"');
    expect(html).toContain('aria-label="Show new viewer password"');
    expect(html).toContain('aria-label="Show confirm viewer password"');

    const passwordInputMatches = html.match(/type="password"/g) || [];
    expect(passwordInputMatches.length).toBe(5);
  });

  it('SuperAdminDashboard renders Admin & Viewer password toggles cleanly', () => {
    const html = renderToString(
      <MemoryRouter>
        <SuperAdminDashboard />
      </MemoryRouter>
    );
    expect(html).toContain('aria-label="Show admin password"');
    expect(html).toContain('aria-label="Show viewer password"');
  });
});
