import mongoose, { Schema, Document, Types } from 'mongoose';
import { MediaProcessingStatus, MemoryVisibility, MemoryStatus } from '../constants/index.ts';

export type MediaCategory = 'MEMORY' | 'PROFILE_PHOTO' | 'BACKUP';
export type MediaStorageProvider = 'appwrite' | 'local' | 's3' | 'external';

export interface IMedia extends Document {
  _id: Types.ObjectId;
  familyId: Types.ObjectId;
  memoryId?: Types.ObjectId;
  memberId?: Types.ObjectId;
  mediaCategory: MediaCategory;
  storageProvider: MediaStorageProvider;
  appwriteFileId?: string;
  appwriteThumbnailFileId?: string;
  appwriteBucketId?: string;
  uploadedBy: Types.ObjectId;
  originalFileName: string;
  storageKey: string;
  mimeType: string;
  fileSize: number;
  sha256Checksum: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnailStorageKey?: string;
  processingStatus: MediaProcessingStatus;
  visibility: MemoryVisibility;
  status: MemoryStatus;
  createdAt: Date;
  updatedAt: Date;
}

const MediaSchema = new Schema<IMedia>(
  {
    familyId: {
      type: Schema.Types.ObjectId,
      ref: 'Family',
      required: true,
      index: true,
    },
    memoryId: {
      type: Schema.Types.ObjectId,
      ref: 'Memory',
      required: false,
      index: true,
    },
    memberId: {
      type: Schema.Types.ObjectId,
      ref: 'FamilyMember',
      required: false,
      index: true,
    },
    mediaCategory: {
      type: String,
      enum: ['MEMORY', 'PROFILE_PHOTO', 'BACKUP'],
      default: 'MEMORY',
      index: true,
    },
    storageProvider: {
      type: String,
      enum: ['appwrite', 'local', 's3', 'external'],
      default: 'appwrite',
      index: true,
    },
    appwriteFileId: {
      type: String,
      index: true,
    },
    appwriteThumbnailFileId: {
      type: String,
    },
    appwriteBucketId: {
      type: String,
    },
    uploadedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    originalFileName: {
      type: String,
      required: true,
      trim: true,
    },
    storageKey: {
      type: String,
      required: true,
      unique: true,
    },
    mimeType: {
      type: String,
      required: true,
      index: true,
    },
    fileSize: {
      type: Number,
      required: true,
    },
    sha256Checksum: {
      type: String,
      required: true,
      index: true,
    },
    width: {
      type: Number,
    },
    height: {
      type: Number,
    },
    duration: {
      type: Number,
    },
    thumbnailStorageKey: {
      type: String,
    },
    processingStatus: {
      type: String,
      enum: Object.values(MediaProcessingStatus),
      default: MediaProcessingStatus.READY,
      index: true,
    },
    visibility: {
      type: String,
      enum: Object.values(MemoryVisibility),
      default: MemoryVisibility.FAMILY,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(MemoryStatus),
      default: MemoryStatus.ACTIVE,
      index: true,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

// Indexes
MediaSchema.index({ familyId: 1, memoryId: 1, status: 1 });
MediaSchema.index({ familyId: 1, memberId: 1, mediaCategory: 1, status: 1 });
MediaSchema.index({ familyId: 1, sha256Checksum: 1 });
MediaSchema.index({ memoryId: 1, status: 1 });

export const Media = mongoose.model<IMedia>('Media', MediaSchema);
