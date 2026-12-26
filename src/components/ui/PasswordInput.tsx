import React, { useEffect, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Input, InputProps } from './Input.tsx';

export interface PasswordInputProps extends Omit<InputProps, 'type' | 'rightIcon'> {
  /** Optional custom aria-label/title when password is hidden */
  showLabel?: string;
  /** Optional custom aria-label/title when password is visible */
  hideLabel?: string;
  /** Optional key that resets visibility back to hidden when changed (e.g. modal open state or selected record ID) */
  resetKey?: unknown;
}

export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ label, showLabel, hideLabel, resetKey, disabled, ...props }, ref) => {
    const [isVisible, setIsVisible] = useState(false);

    useEffect(() => {
      if (resetKey !== undefined) {
        setIsVisible(false);
      }
    }, [resetKey]);

    const isConfirmField =
      typeof label === 'string' && label.toLowerCase().includes('confirm');

    const resolvedShowLabel =
      showLabel || (isConfirmField ? 'Show confirm password' : 'Show password');
    const resolvedHideLabel =
      hideLabel || (isConfirmField ? 'Hide confirm password' : 'Hide password');

    const toggleLabel = isVisible ? resolvedHideLabel : resolvedShowLabel;

    return (
      <Input
        ref={ref}
        label={label}
        disabled={disabled}
        type={isVisible ? 'text' : 'password'}
        rightIcon={
          <button
            type="button"
            disabled={disabled}
            onClick={() => setIsVisible((prev) => !prev)}
            aria-label={toggleLabel}
            aria-pressed={isVisible}
            title={toggleLabel}
            className="p-1 -mr-1 rounded-md text-[#64748B] hover:text-[#0F172A] hover:bg-slate-100 transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-[#BFDBFE] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer flex items-center justify-center"
          >
            {isVisible ? (
              <EyeOff className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Eye className="w-4 h-4" aria-hidden="true" />
            )}
          </button>
        }
        {...props}
      />
    );
  }
);

PasswordInput.displayName = 'PasswordInput';
