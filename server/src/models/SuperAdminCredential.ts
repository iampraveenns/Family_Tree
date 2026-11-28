import mongoose, { Schema, Document, Types } from 'mongoose';

export const SUPER_ADMIN_SINGLETON_KEY = 'MASTER_ADMIN' as const;

export interface ISuperAdminCredential extends Document {
  _id: Types.ObjectId;
  singletonKey: typeof SUPER_ADMIN_SINGLETON_KEY;
  email: string;
  passwordHash: string;
  updatedAt: Date;
  createdAt: Date;
}

const SuperAdminCredentialSchema = new Schema<ISuperAdminCredential>(
  {
    singletonKey: {
      type: String,
      required: true,
      unique: true,
      default: SUPER_ADMIN_SINGLETON_KEY,
      enum: [SUPER_ADMIN_SINGLETON_KEY],
      immutable: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      validate: {
        validator: (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
        message: 'A valid Master Admin email address is required',
      },
    },
    passwordHash: {
      type: String,
      required: true,
      trim: true,
      minlength: [20, 'Password hash must be a valid cryptographic hash'],
    },
  },
  {
    collection: 'super_admin_credentials',
    timestamps: true,
    toJSON: {
      transform: (_, ret) => {
        delete (ret as Record<string, unknown>).passwordHash;
        return ret;
      },
    },
  }
);

export const SuperAdminCredential =
  (mongoose.models.SuperAdminCredential as mongoose.Model<ISuperAdminCredential>) ||
  mongoose.model<ISuperAdminCredential>('SuperAdminCredential', SuperAdminCredentialSchema);
