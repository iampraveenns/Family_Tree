import mongoose, { Schema, Document, Types } from 'mongoose';

export interface ICustomerTenant extends Document {
  _id: Types.ObjectId;
  customerId: string;
  customerName: string;
  customerEmail: string;
  customerMobile: string;
  adminCode: string;
  adminEmail: string;
  adminPasswordHash: string;
  viewerLoginCode: string;
  viewerPasswordHash: string;
  familyTreeName: string;
  familyTreeId: Types.ObjectId;
  createdTime: Date;
  createdAt: Date;
  updatedAt: Date;
}

const CustomerTenantSchema = new Schema<ICustomerTenant>(
  {
    customerId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      minlength: [2, 'Customer ID must be at least 2 characters'],
    },
    customerName: {
      type: String,
      required: true,
      trim: true,
    },
    customerEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
      index: true,
    },
    customerMobile: {
      type: String,
      default: '',
      trim: true,
    },
    adminCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    adminEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    adminPasswordHash: {
      type: String,
      required: true,
      trim: true,
    },
    viewerLoginCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
    },
    viewerPasswordHash: {
      type: String,
      default: '',
      trim: true,
    },
    familyTreeName: {
      type: String,
      required: true,
      trim: true,
    },
    familyTreeId: {
      type: Schema.Types.ObjectId,
      ref: 'Family',
      required: true,
      unique: true,
    },
    createdTime: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    collection: 'customer_tenants',
    timestamps: true,
    toJSON: {
      transform: (_, ret) => {
        delete (ret as Record<string, unknown>).adminPasswordHash;
        delete (ret as Record<string, unknown>).viewerPasswordHash;
        return ret;
      },
    },
  }
);

// Descending sort index for tenant listings (unique/lookup indexes are declared on the fields above)
CustomerTenantSchema.index({ createdTime: -1 });

export const CustomerTenant =
  (mongoose.models.CustomerTenant as mongoose.Model<ICustomerTenant>) ||
  mongoose.model<ICustomerTenant>('CustomerTenant', CustomerTenantSchema);
