import React, { memo } from 'react';
import { Handle, Position, NodeProps } from 'reactflow';
import { UserPlus, Heart, Plus, Loader2 } from 'lucide-react';

export interface StarterNodeData {
  isStarterNode: true;
  starterType: 'member' | 'spouse';
  title?: string;
  label?: string;
  ctaLabel?: string;
  partnerMemberId?: string;
  isLoading?: boolean;
  canAddRelatives?: boolean;
  onAddStarterMember?: () => void;
  onAddStarterSpouse?: (partnerId?: string) => void;
}

export const StarterMemberNode: React.FC<NodeProps<StarterNodeData>> = memo(({ data }) => {
  const isMember = data.starterType === 'member';
  const isLoading = Boolean(data.isLoading);
  const canAddRelatives = data.canAddRelatives !== false;

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isLoading || !canAddRelatives) return;
    if (isMember) {
      data.onAddStarterMember?.();
    } else {
      data.onAddStarterSpouse?.(data.partnerMemberId);
    }
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      if (isLoading) return;
      if (isMember) {
        data.onAddStarterMember?.();
      } else {
        data.onAddStarterSpouse?.(data.partnerMemberId);
      }
    }
  };

  return (
    <div
      role="region"
      tabIndex={0}
      style={{
        width: 280,
        height: 160,
        backgroundColor: '#FFF8D6',
        borderColor: '#F5E7A3',
        color: '#263449',
      }}
      aria-label={isMember ? 'Empty starter member card' : 'Empty starter spouse card'}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      className="group relative w-[280px] h-[160px] box-border rounded-2xl border-[1.5px] p-2.5 sm:p-3 transition-all duration-200 ease-out select-none flex flex-col justify-between items-center text-center shadow-xs hover:-translate-y-0.5 hover:shadow-md hover:border-[#D4B83E] overflow-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[#D4B83E] focus-visible:ring-offset-2"
    >
      {/* Target/Source Connection Handles for Left/Right Couple Linking */}
      <Handle
        type="target"
        position={Position.Left}
        id="left"
        className="!opacity-0 !bg-transparent !border-0 !w-1 !h-1 pointer-events-none"
      />
      <Handle
        type="source"
        position={Position.Right}
        id="right"
        className="!opacity-0 !bg-transparent !border-0 !w-1 !h-1 pointer-events-none"
      />
      <Handle
        type="target"
        position={Position.Top}
        id="top"
        className="!opacity-0 !bg-transparent !border-0 !w-1 !h-1 pointer-events-none"
      />
      <Handle
        type="source"
        position={Position.Bottom}
        id="bottom"
        className="!opacity-0 !bg-transparent !border-0 !w-1 !h-1 pointer-events-none"
      />

      {/* Top Accent Bar (matches HeritageMemberNode) */}
      <div
        className="absolute top-0 left-6 right-6 h-0.5 rounded-full bg-[#D4B83E]"
      />

      {/* Top Row: Gen Badge & Status */}
      <div className="flex items-center justify-between w-full pt-0.5">
        <span className="px-2 py-0.5 rounded-md bg-white/90 border border-[#F5E7A3] text-[#263449] text-[10px] font-bold tracking-tight uppercase shadow-2xs">
          {isMember ? 'Gen 1 • Root' : 'Gen 1 • Spouse'}
        </span>
        <span className="text-[10px] font-semibold text-[#263449]/70">
          {isMember ? 'Root Ancestor' : 'Partner'}
        </span>
      </div>

      {/* Middle Section: Avatar / Icon, Role & Subtitle */}
      <div className="flex items-center gap-2.5 w-full text-left px-1 my-auto">
        <div
          className="w-11 h-11 rounded-full border border-[#F5E7A3] bg-white text-[#263449] flex items-center justify-center transition-transform group-hover:scale-105 shrink-0 shadow-xs"
        >
          {isMember ? (
            <UserPlus className="w-5 h-5 text-[#2563EB] stroke-[2]" />
          ) : (
            <Heart className="w-5 h-5 text-[#E11D48] fill-[#E11D48]/25 stroke-[2]" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] font-bold text-[#263449] leading-tight truncate">
            {isMember ? 'Add Root Member' : 'Add Spouse'}
          </h3>
          <p className="text-[11px] text-[#263449]/75 mt-0.5 leading-tight truncate">
            {!canAddRelatives
              ? (isMember ? 'Root member (View-only)' : 'Spouse (View-only)')
              : (isMember ? 'Start your family tree' : 'Connect spouse to root')}
          </p>
        </div>
      </div>

      {/* Bottom Primary CTA Action Button */}
      <div className="w-full">
        <button
          type="button"
          disabled={isLoading || !canAddRelatives}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          aria-label={
            !canAddRelatives
              ? 'View-Only Access'
              : isMember
              ? 'Add Root Member'
              : 'Add Spouse'
          }
          aria-busy={isLoading}
          className={`w-full py-1.5 px-3 rounded-xl text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-all shadow-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-1 ${
            !canAddRelatives
              ? 'bg-slate-100 border border-[#F5E7A3] text-slate-500 cursor-not-allowed opacity-75'
              : isMember
              ? 'bg-[#2563EB] hover:bg-[#1D4ED8] text-white active:scale-[0.98] focus-visible:ring-[#2563EB] cursor-pointer'
              : 'bg-white border border-[#F5E7A3] text-[#263449] hover:bg-[#FFF8D6] hover:border-[#D4B83E] active:scale-[0.98] focus-visible:ring-[#F5E7A3] cursor-pointer'
          }`}
        >
          {isLoading ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>{isMember ? 'Adding...' : 'Connecting...'}</span>
            </>
          ) : !canAddRelatives ? (
            <span>View-Only Access</span>
          ) : isMember ? (
            <>
              <Plus className="w-3.5 h-3.5 stroke-[2.5]" />
              <span>Add Root Member</span>
            </>
          ) : (
            <>
              <Heart className="w-3.5 h-3.5 text-[#E11D48] fill-[#E11D48]/30" />
              <span>Add Spouse</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
});
