import { Memory } from '../models/Memory.ts';
import { MemoryType } from '../constants/index.ts';
import { logger } from '../utils/logger.ts';

/**
 * Maps obsolete or removed memory types to the supported formats.
 * Preserves user context by appending the legacy category name to tags.
 */
export function remapLegacyMemoryType(oldType: string): { newType: MemoryType; legacyTag: string } {
  const normalized = (oldType || '').trim().toUpperCase();

  switch (normalized) {
    case 'ORAL_HISTORY':
      return { newType: MemoryType.AUDIO, legacyTag: 'oral-history' };

    case 'LETTER':
      return { newType: MemoryType.DOCUMENT, legacyTag: 'letter' };

    case 'CERTIFICATE':
      return { newType: MemoryType.DOCUMENT, legacyTag: 'certificate' };

    case 'HEIRLOOM':
      return { newType: MemoryType.PHOTO, legacyTag: 'heirloom' };

    case 'VIDEO':
      return { newType: MemoryType.VIDEO, legacyTag: 'video' };

    case 'FAMILY_NARRATIVE':
      return { newType: MemoryType.STORY, legacyTag: 'family-narrative' };

    case 'OTHER':
    default:
      return { newType: MemoryType.STORY, legacyTag: 'legacy-archive' };
  }
}

/**
 * Idempotent, non-exiting migration hook for database records.
 * Safe to invoke during server startup; never connects, disconnects, or calls process.exit.
 */
export async function runMemoryTypeMigration(): Promise<{
  scanned: number;
  migrated: number;
  details: Array<{ id: string; oldType: string; newType: MemoryType; title: string }>;
}> {
  const legacyMemories = await Memory.find({
    memoryType: { $nin: Object.values(MemoryType) as MemoryType[] },
  } as any);

  const details: Array<{ id: string; oldType: string; newType: MemoryType; title: string }> = [];

  for (const record of legacyMemories) {
    const oldType = record.memoryType as unknown as string;
    const { newType, legacyTag } = remapLegacyMemoryType(oldType);

    const existingTags = Array.isArray(record.tags) ? record.tags : [];
    const updatedTags = existingTags.includes(legacyTag)
      ? existingTags
      : [...existingTags, legacyTag];

    record.memoryType = newType;
    record.tags = updatedTags;
    await record.save();

    details.push({
      id: record._id.toString(),
      oldType,
      newType,
      title: record.title,
    });
  }

  if (details.length > 0) {
    logger.info(
      { migratedCount: details.length, details },
      'Memory type migration completed successfully: legacy categories re-mapped to supported formats.'
    );
  } else {
    logger.debug('Memory type migration check: all records conform to supported memory types.');
  }

  return {
    scanned: legacyMemories.length,
    migrated: details.length,
    details,
  };
}
