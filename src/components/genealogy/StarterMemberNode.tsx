import React, { memo } from 'react';
import { Handle, Position, NodeProps } from 'reactflow';
import { UserPlus, Heart, Plus, Loader2 } from 'lucide-react';
import { NODE_WIDTH, NODE_HEIGHT } from '../../utils/treeLayout.ts';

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
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        backgroundColor: '#FFFFFF',
        borderColor: '#000000',
        color: '#000000',
      }}
      aria-label={isMember ? 'Empty starter member card' : 'Empty starter spouse card'}
      onPointerDown={handlePointerDown}
      onMouseDown={handleMouseDown}
      className="group relative w-[340px] h-[216px] box-border rounded-2xl border-[1.5px] border-[#000000] bg-white px-3.5 py-3 transition-all duration-200 ease-out select-none flex flex-col justify-between items-center text-center shadow-[0_2px_10px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 hover:shadow-[0_8px_22px_rgba(0,0,0,0.12)] overflow-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-black focus-visible:ring-offset-2"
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

      {/* Top Row: Gen Badge & Status */}
      <div className="flex items-center justify-between w-full pt-0.5">
        <span className="px-2 py-0.5 rounded-md bg-neutral-100 border border-neutral-300 text-black text-[13px] font-bold tracking-tight uppercase leading-tight">
          {isMember ? 'Gen 1 • Root' : 'Gen 1 • Spouse'}
        </span>
        <span className="text-[13px] font-medium text-neutral-600">
          {isMember ? 'Root Ancestor' : 'Partner'}
        </span>
      </div>

      {/* Middle Section: Rectangular Rounded Icon Frame, Role & Subtitle */}
      <div className="flex items-center gap-3 w-full text-left px-1 my-auto">
        <div
          className="w-[64px] h-[76px] rounded-xl border border-black/15 bg-neutral-50 text-black flex items-center justify-center transition-transform group-hover:scale-[1.03] shrink-0"
        >
          {isMember ? (
            <UserPlus className="w-6 h-6 text-neutral-900 stroke-[1.8]" />
          ) : (
            <Heart className="w-6 h-6 text-[#E11D48] fill-[#E11D48]/20 stroke-[1.8]" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <h3 className="text-[17px] font-bold text-black leading-tight truncate">
            {isMember ? 'Add Root Member' : 'Add Spouse'}
          </h3>
          <p className="text-[14px] text-neutral-600 mt-1 leading-snug truncate">
            {!canAddRelatives
              ? (isMember ? 'Root member (View-only)' : 'Spouse (View-only)')
              : (isMember ? 'Start your family tree' : 'Connect spouse to root')}
          </p>
        </div>
      </div>

      {/* Bottom Primary CTA Action Button */}
      <div className="w-full pt-2 border-t border-neutral-200">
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
          className={`w-full py-2 px-3 rounded-lg text-[15px] font-semibold flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-1 ${
            !canAddRelatives
              ? 'bg-neutral-100 border border-neutral-300 text-neutral-500 cursor-not-allowed opacity-75'
              : isMember
              ? 'bg-black hover:bg-neutral-800 text-white active:scale-[0.99] focus-visible:ring-black cursor-pointer'
              : 'bg-white border border-black text-black hover:bg-black hover:text-white active:scale-[0.99] focus-visible:ring-black cursor-pointer'
          }`}
        >
          {isLoading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{isMember ? 'Adding...' : 'Connecting...'}</span>
            </>
          ) : !canAddRelatives ? (
            <span>View-Only Access</span>
          ) : isMember ? (
            <>
              <Plus className="w-4 h-4 stroke-[2.5]" />
              <span>Add Root Member</span>
            </>
          ) : (
            <>
              <Heart className="w-4 h-4 text-current" />
              <span>Add Spouse</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
});
