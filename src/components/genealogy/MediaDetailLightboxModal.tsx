import React, { useEffect, useState, useRef } from 'react';
import {
  X,
  Calendar,
  MapPin,
  Tag,
  Download,
  Image as ImageIcon,
  Video,
  Headphones,
  BookOpen,
  FileText,
  Sparkles,
  ExternalLink,
  Play,
  Trash2,
  Loader2,
} from 'lucide-react';
import { Memory, FamilyMember } from '../../types/index.ts';
import { MemberAvatar } from '../ui/MemberAvatar.tsx';
import {
  resolveMediaStreamUrl,
  getMemoryCoverUrl,
  getMemoryPosterImageUrl,
  getMemoryVideoUrl,
  getMemoryAudioUrl,
  resolveMemoryAuthor,
  getVideoPreviewSrc,
} from '../../utils/mediaUtils.ts';
import { formatSingleDate } from './HeritageMemberNode.tsx';

export interface MediaDetailLightboxModalProps {
  isOpen: boolean;
  onClose: () => void;
  memory: Memory | null;
  members: FamilyMember[];
  onSelectMember?: (member: FamilyMember) => void;
  onDeleteMedia?: (mediaId: string, memoryId: string) => Promise<boolean | void> | boolean | void;
  onDeleteMemory?: (memoryId: string) => Promise<boolean | void> | boolean | void;
}

export const MediaDetailLightboxModal: React.FC<MediaDetailLightboxModalProps> = ({
  isOpen,
  onClose,
  memory,
  members,
  onSelectMember,
  onDeleteMedia,
  onDeleteMemory,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [isVideoReady, setIsVideoReady] = useState(false);
  const [isVideoPlaying, setIsVideoPlaying] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [posterError, setPosterError] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'media' | 'memory' | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Reset video player and confirmation state whenever modal opens or memory changes
  useEffect(() => {
    setIsVideoReady(false);
    setIsVideoPlaying(false);
    setVideoError(false);
    setPosterError(false);
    setConfirmAction(null);
    setIsDeleting(false);
    setDeleteError(null);
  }, [isOpen, memory?.id]);

  // Prevent background page scrolling while lightbox is active
  useEffect(() => {
    if (!isOpen) return;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = originalOverflow;
    };
  }, [isOpen]);

  if (!isOpen || !memory) return null;

  const mType = (memory.memoryType || (memory as any).type || 'PHOTO').toUpperCase();
  const coverUrl = getMemoryCoverUrl(memory);
  const posterUrl = getMemoryPosterImageUrl(memory);
  const hasValidPoster = Boolean(posterUrl && !posterError);
  const formattedDate = formatSingleDate(memory.eventDate || (memory as any).date);

  const videoAsset = memory.media?.find((a) => a.mimeType?.startsWith('video/'));
  const audioAsset = memory.media?.find((a) => a.mimeType?.startsWith('audio/'));
  const videoUrl = getMemoryVideoUrl(memory) || (videoAsset ? resolveMediaStreamUrl(videoAsset, undefined, true) : null);
  const audioUrl = getMemoryAudioUrl(memory) || (audioAsset ? resolveMediaStreamUrl(audioAsset) : null);

  // Resolve tagged members
  const memberMap = new Map<string, FamilyMember>();
  members.forEach((m) => {
    memberMap.set(m.id, m);
    if ((m as any)._id) memberMap.set((m as any)._id.toString(), m);
  });
  const rawMemberIds = memory.memberIds || (memory as any).relatedMemberIds || [];
  const taggedMembers = rawMemberIds
    .map((id: any) => memberMap.get(id?.toString()))
    .filter(Boolean) as FamilyMember[];

  const { authorMember, authorName, authorPhoto } = resolveMemoryAuthor(memory, members, memberMap);

  const primaryMedia =
    videoAsset ||
    audioAsset ||
    memory.media?.[0] ||
    (memory.coverMedia?.id ? memory.coverMedia : null);
  const primaryMediaId = primaryMedia?.id || (primaryMedia as any)?._id?.toString() || null;

  const handleConfirmDeleteMedia = async () => {
    if (!onDeleteMedia || !primaryMediaId) return;
    try {
      setIsDeleting(true);
      setDeleteError(null);
      const ok = await onDeleteMedia(primaryMediaId, memory.id);
      if (ok === false) {
        setDeleteError('Unable to delete media file. Please check permissions and try again.');
      } else {
        setConfirmAction(null);
      }
    } catch (err: any) {
      setDeleteError(err?.message || 'Unable to delete media file.');
    } finally {
      setIsDeleting(false);
    }
  };

  const handleConfirmDeleteMemory = async () => {
    if (!onDeleteMemory) return;
    try {
      setIsDeleting(true);
      setDeleteError(null);
      const ok = await onDeleteMemory(memory.id);
      if (ok === false) {
        setDeleteError('Unable to delete this memory. Please check permissions and try again.');
      } else {
        setConfirmAction(null);
        onClose();
      }
    } catch (err: any) {
      setDeleteError(err?.message || 'Unable to delete this memory.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Media detail for ${memory.title}`}
      className="fixed inset-0 z-50 flex items-start justify-center pt-16 sm:pt-20 pb-8 px-3 sm:px-6 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-3xl bg-[#FFF8D6] rounded-3xl overflow-hidden shadow-2xl flex flex-col h-auto max-h-[calc(100vh-6.5rem)] animate-in zoom-in-95 duration-150 border-2 border-[#F5E7A3] my-auto text-[#263449]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header - Fixed & Locked with Soft Butter-Yellow Styling */}
        <div className="flex items-center justify-between p-4 border-b border-[#F5E7A3] bg-[#FFF8D6] shrink-0 z-10">
          <div className="flex items-center gap-3 min-w-0">
            <MemberAvatar
              member={authorMember || ({ firstName: authorName.split(' ')[0] || 'F', lastName: authorName.split(' ')[1] || 'M' } as any)}
              src={authorPhoto || authorMember?.profilePhoto}
              gender={authorMember?.gender}
              size="sm"
              className="w-9 h-9 ring-2 ring-[#F5E7A3] shrink-0"
            />
            <div className="min-w-0">
              <h3 className="text-base font-bold text-[#263449] leading-tight truncate">
                {memory.title}
              </h3>
              <p className="text-[11px] text-[#263449]/70 truncate">
                {mType} Memory {formattedDate ? `• ${formattedDate}` : ''} • Added by <strong className="text-[#263449] font-bold">{authorName}</strong>
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-2 text-[#263449]/70 hover:text-[#263449] hover:bg-[#F5E7A3]/50 rounded-full transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Media Presentation Stage - Fixed & Positionally Stable */}
        <div className="shrink-0 w-full bg-slate-950 flex items-center justify-center overflow-hidden max-h-[50vh]">
          {videoUrl || mType === 'VIDEO' ? (
            <div className="relative w-full aspect-video max-h-[50vh] flex items-center justify-center bg-gradient-to-br from-slate-900 via-slate-800 to-indigo-950 overflow-hidden">
              {/* Static poster or styled preview backdrop while video metadata/frame loads or if error */}
              {hasValidPoster ? (
                <img
                  src={posterUrl!}
                  alt={memory.title}
                  onError={() => setPosterError(true)}
                  className={`absolute inset-0 w-full h-full object-contain transition-opacity duration-200 ${
                    isVideoReady && !videoError ? 'opacity-0 pointer-events-none' : 'opacity-100'
                  }`}
                />
              ) : (
                <div
                  className={`absolute inset-0 flex flex-col items-center justify-center text-white/85 p-8 transition-opacity duration-200 ${
                    isVideoReady && !videoError ? 'opacity-0 pointer-events-none' : 'opacity-100'
                  }`}
                >
                  <div className="w-14 h-14 rounded-2xl bg-white/10 border border-white/15 flex items-center justify-center mb-2.5">
                    <Video className="w-7 h-7 text-[#D4B83E]" />
                  </div>
                  <p className="text-xs font-medium text-slate-200">
                    {videoError
                      ? 'Video preview unavailable in this browser'
                      : videoUrl
                      ? 'Loading video frame...'
                      : 'Video file recorded'}
                  </p>
                </div>
              )}

              {videoUrl && !videoError && (
                <>
                  <video
                    key={`${memory.id}-${videoUrl}`}
                    ref={videoRef}
                    src={getVideoPreviewSrc(videoUrl)}
                    controls
                    playsInline
                    preload="metadata"
                    poster={hasValidPoster ? posterUrl! : undefined}
                    onLoadedMetadata={(e) => {
                      setIsVideoReady(true);
                      try {
                        const el = e.currentTarget;
                        if (!hasValidPoster && el.paused && el.readyState >= 1 && el.currentTime < 0.05) {
                          el.currentTime = 0.1;
                        }
                      } catch {
                        // Ignore seek errors on streams without byte-range support
                      }
                    }}
                    onLoadedData={() => setIsVideoReady(true)}
                    onSeeked={() => setIsVideoReady(true)}
                    onCanPlay={() => setIsVideoReady(true)}
                    onPlay={() => {
                      setIsVideoPlaying(true);
                      setIsVideoReady(true);
                    }}
                    onPause={() => setIsVideoPlaying(false)}
                    onEnded={() => setIsVideoPlaying(false)}
                    onError={() => setVideoError(true)}
                    className={`relative z-10 w-full h-full max-h-[50vh] object-contain transition-opacity duration-200 ${
                      isVideoReady ? 'opacity-100' : 'opacity-0'
                    }`}
                  />

                  {/* Clean center Play trigger over the static frame before playback starts */}
                  {isVideoReady && !isVideoPlaying && (
                    <button
                      type="button"
                      onClick={() => {
                        videoRef.current?.play().catch(() => {});
                      }}
                      aria-label="Play video"
                      className="absolute z-20 w-16 h-16 rounded-full bg-white/95 hover:bg-white text-[#2563EB] flex items-center justify-center shadow-2xl hover:scale-105 transition-transform cursor-pointer"
                    >
                      <Play className="w-7 h-7 ml-1 fill-[#2563EB]" />
                    </button>
                  )}
                </>
              )}
            </div>
          ) : audioUrl || mType === 'AUDIO' ? (
            <div className="w-full p-6 bg-[#FFF8D6] border-b border-[#F5E7A3] flex flex-col items-center justify-center text-center">
              <div className="w-14 h-14 rounded-2xl bg-[#D4B83E] text-white flex items-center justify-center mb-3 shadow-md">
                <Headphones className="w-7 h-7" />
              </div>
              <h4 className="text-sm font-bold text-[#263449] mb-1">Spoken Family Narrative</h4>
              <p className="text-xs text-[#263449]/80 mb-4 max-w-md">
                Listen to oral recollections and historical audio preserved by family members.
              </p>
              {audioUrl ? (
                <audio controls src={audioUrl} className="w-full max-w-md" autoPlay />
              ) : (
                <p className="text-xs text-[#263449]/60 italic">Audio recording preserved in vault.</p>
              )}
            </div>
          ) : coverUrl ? (
            <div className="w-full bg-slate-900 flex items-center justify-center max-h-[50vh] overflow-hidden">
              <img
                src={coverUrl}
                alt={memory.title}
                className="w-full h-full object-contain max-h-[50vh]"
              />
            </div>
          ) : null}
        </div>

        {/* Scrollable Chronicle & Tagged Members Details Area */}
        <div className="flex-1 min-h-0 overflow-y-auto bg-[#FFF8D6]">
          {/* Metadata Details */}
          <div className="p-5 space-y-4">
            {/* Description */}
            {memory.description && (
              <div>
                <h5 className="text-xs font-bold uppercase tracking-wider text-[#263449]/70 mb-1">
                  Chronicle & Narrative
                </h5>
                <p className="text-sm text-[#263449] leading-relaxed whitespace-pre-line">
                  {memory.description}
                </p>
              </div>
            )}

            {/* Event Date and Location */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-[#F5E7A3] text-xs">
              {formattedDate && (
                <div className="flex items-center gap-2 text-[#263449]">
                  <Calendar className="w-4 h-4 text-[#D4B83E] shrink-0" />
                  <span><strong>Date:</strong> {formattedDate}</span>
                </div>
              )}
              {memory.location && (
                <div className="flex items-center gap-2 text-[#263449]">
                  <MapPin className="w-4 h-4 text-[#D4B83E] shrink-0" />
                  <span><strong>Location:</strong> {memory.location}</span>
                </div>
              )}
            </div>

            {/* Tagged Relatives */}
            {taggedMembers.length > 0 && (
              <div className="pt-3 border-t border-[#F5E7A3] flex flex-col gap-1.5">
                <span className="text-[10px] font-semibold text-[#263449]/70 flex items-center gap-1">
                  <span>Tagged in tree:</span>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {taggedMembers.map((rel) => (
                    <button
                      key={rel.id}
                      type="button"
                      onClick={() => {
                        onClose();
                        onSelectMember?.(rel);
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/90 hover:bg-[#FFF8D6] text-[#263449] text-[11px] font-medium transition-colors cursor-pointer border border-[#F5E7A3] shadow-2xs"
                      title={`Focus ${rel.displayName || `${rel.firstName} ${rel.lastName}`} in family tree`}
                    >
                      <MemberAvatar
                        member={rel}
                        name={`${rel.firstName} ${rel.lastName}`}
                        src={rel.profilePhoto || (rel as any).profileImageUrl}
                        gender={rel.gender}
                        size="xs"
                      />
                      <span>{rel.displayName || `${rel.firstName} ${rel.lastName}`}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Tags */}
            {memory.tags && memory.tags.length > 0 && (
              <div className="pt-2 flex flex-wrap gap-1.5 text-xs text-[#263449]/70">
                {memory.tags.map((t, i) => (
                  <span key={i} className="px-2 py-0.5 rounded-md bg-white/80 border border-[#F5E7A3] text-[#263449]">
                    #{t}
                  </span>
                ))}
              </div>
            )}

            {/* Inline Delete Actions */}
            {(onDeleteMedia && primaryMediaId) || onDeleteMemory ? (
              <div className="pt-3 border-t border-[#F5E7A3] space-y-2">
                {deleteError && (
                  <div className="px-3 py-2 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs font-medium">
                    {deleteError}
                  </div>
                )}

                {confirmAction ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-red-50 border border-red-200">
                    <span className="text-xs font-medium text-red-800">
                      {confirmAction === 'media'
                        ? 'Remove this media file from cloud storage and this memory?'
                        : 'Delete this memory and remove its attached media files from cloud storage?'}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => setConfirmAction(null)}
                        className="px-2.5 py-1 rounded-lg bg-white border border-slate-300 text-slate-700 text-xs font-medium hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={isDeleting}
                        data-testid={`confirm-delete-${confirmAction}-btn`}
                        onClick={confirmAction === 'media' ? handleConfirmDeleteMedia : handleConfirmDeleteMemory}
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                      >
                        {isDeleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                        <span>{isDeleting ? 'Deleting...' : 'Confirm Delete'}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {onDeleteMedia && primaryMediaId && (
                      <button
                        type="button"
                        data-testid="lightbox-delete-media-btn"
                        onClick={() => {
                          setDeleteError(null);
                          setConfirmAction('media');
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-red-50 border border-red-200 text-red-700 text-xs font-semibold transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete Media</span>
                      </button>
                    )}
                    {onDeleteMemory && (
                      <button
                        type="button"
                        data-testid="lightbox-delete-memory-btn"
                        onClick={() => {
                          setDeleteError(null);
                          setConfirmAction('memory');
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete Memory</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};
