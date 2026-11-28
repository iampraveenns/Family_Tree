import mongoose, { Schema } from 'mongoose';

export interface ISequenceCounter {
  _id: string;
  seq: number;
}

const SequenceCounterSchema = new Schema<ISequenceCounter>(
  {
    _id: {
      type: String,
      required: true,
      trim: true,
    },
    seq: {
      type: Number,
      required: true,
      default: 1000,
      min: [0, 'Sequence number cannot be negative'],
      validate: {
        validator: Number.isInteger,
        message: 'Sequence value must be an integer',
      },
    },
  },
  {
    collection: 'sequence_counters',
    versionKey: false,
  }
);

export const SequenceCounter =
  (mongoose.models.SequenceCounter as mongoose.Model<ISequenceCounter>) ||
  mongoose.model<ISequenceCounter>('SequenceCounter', SequenceCounterSchema);
