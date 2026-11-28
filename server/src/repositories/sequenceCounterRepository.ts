import { ClientSession } from 'mongoose';
import { SequenceCounter } from '../models/SequenceCounter.ts';
import { CustomerTenant } from '../models/CustomerTenant.ts';

export const CUSTOMER_ID_SEQUENCE_KEY = 'customer_id';
export const DEFAULT_CUSTOMER_SEQUENCE_BASE = 1000;

export class SequenceCounterRepository {
  /**
   * Extracts the numeric suffix from a customer ID such as CUST-1001 -> 1001.
   */
  extractCustomerNumber(customerId: string): number | null {
    if (typeof customerId !== 'string') return null;
    const match = customerId.trim().match(/^CUST-(\d+)$/i);
    if (!match) return null;
    const parsed = parseInt(match[1], 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  /**
   * Atomically initializes the sequence counter to at least `minValue`.
   */
  async syncMinimumSequence(
    counterId: string = CUSTOMER_ID_SEQUENCE_KEY,
    minValue: number = DEFAULT_CUSTOMER_SEQUENCE_BASE,
    session?: ClientSession | null
  ): Promise<number> {
    const safeMin = Math.max(DEFAULT_CUSTOMER_SEQUENCE_BASE, Math.floor(minValue));
    const doc = await SequenceCounter.findOneAndUpdate(
      { _id: counterId },
      { $max: { seq: safeMin } },
      { upsert: true, returnDocument: 'after', session: session || undefined }
    ).exec();
    return doc?.seq ?? safeMin;
  }

  /**
   * Synchronizes the customer_id sequence counter against the highest existing
   * numeric CUST-<N> record currently stored in CustomerTenant.
   */
  async syncFromExistingTenants(session?: ClientSession | null): Promise<number> {
    const query = CustomerTenant.find({}, { customerId: 1 }).lean();
    if (session) query.session(session);
    const docs = await query.exec();

    let maxNum = DEFAULT_CUSTOMER_SEQUENCE_BASE;
    for (const doc of docs) {
      const parsed = this.extractCustomerNumber(doc.customerId);
      if (parsed !== null && parsed > maxNum) {
        maxNum = parsed;
      }
    }

    return this.syncMinimumSequence(CUSTOMER_ID_SEQUENCE_KEY, maxNum, session);
  }

  /**
   * Atomically increments and returns the next sequence number.
   */
  async getNextSequence(
    counterId: string = CUSTOMER_ID_SEQUENCE_KEY,
    defaultBase: number = DEFAULT_CUSTOMER_SEQUENCE_BASE,
    session?: ClientSession | null
  ): Promise<number> {
    await SequenceCounter.updateOne(
      { _id: counterId },
      { $setOnInsert: { seq: defaultBase } },
      { upsert: true, session: session || undefined }
    ).exec();

    const updated = await SequenceCounter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { returnDocument: 'after', session: session || undefined }
    ).exec();

    return updated ? updated.seq : defaultBase + 1;
  }

  /**
   * Generates the next collision-free sequential Customer ID (e.g., CUST-1002)
   * using MongoDB atomic $inc operations.
   */
  async getNextCustomerId(session?: ClientSession | null): Promise<string> {
    // Ensure counter is at least initialized to the base value (or highest existing tenant)
    const existingCounter = await SequenceCounter.findById(CUSTOMER_ID_SEQUENCE_KEY)
      .session(session || null)
      .exec();
    if (!existingCounter) {
      await this.syncFromExistingTenants(session);
    }

    for (let attempt = 0; attempt < 25; attempt++) {
      const nextSeq = await this.getNextSequence(
        CUSTOMER_ID_SEQUENCE_KEY,
        DEFAULT_CUSTOMER_SEQUENCE_BASE,
        session
      );
      const candidate = `CUST-${nextSeq}`;
      const existsQuery = CustomerTenant.exists({ customerId: candidate });
      if (session) existsQuery.session(session);
      const exists = await existsQuery.exec();
      if (!exists) {
        return candidate;
      }
    }

    // Fallback sync if many manual IDs existed above the counter
    await this.syncFromExistingTenants(session);
    const nextSeq = await this.getNextSequence(
      CUSTOMER_ID_SEQUENCE_KEY,
      DEFAULT_CUSTOMER_SEQUENCE_BASE,
      session
    );
    return `CUST-${nextSeq}`;
  }

  async getCurrentSequence(counterId: string = CUSTOMER_ID_SEQUENCE_KEY): Promise<number | null> {
    const doc = await SequenceCounter.findById(counterId).lean().exec();
    return doc ? doc.seq : null;
  }
}

export const sequenceCounterRepository = new SequenceCounterRepository();
