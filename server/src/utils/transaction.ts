import mongoose, { ClientSession } from 'mongoose';

let transactionsSupportedCache: boolean | null = null;

function isTransactionUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const mongoErr = err as { code?: number; codeName?: string; message?: string };
  if (mongoErr.code === 20 || mongoErr.codeName === 'IllegalOperation') {
    return true;
  }
  const msg = String(mongoErr.message || '');
  return (
    msg.includes('Transaction numbers are only allowed on a replica set member or mongos') ||
    msg.includes('sessions are not supported') ||
    msg.includes('does not support retryable writes')
  );
}

/**
 * Executes an async database operation inside a MongoDB transaction when running on a
 * replica set or sharded cluster (such as MongoDB Atlas). When connected to a standalone
 * MongoDB instance or MongoMemoryServer that does not support transactions, gracefully
 * executes the operation without a transaction session.
 */
export async function runInTransaction<T>(
  operation: (session: ClientSession | null) => Promise<T>
): Promise<T> {
  if (transactionsSupportedCache === false) {
    return operation(null);
  }

  let session: ClientSession | null = null;
  try {
    session = await mongoose.startSession();
  } catch {
    transactionsSupportedCache = false;
    return operation(null);
  }

  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await operation(session);
    });
    transactionsSupportedCache = true;
    return result;
  } catch (err) {
    if (isTransactionUnsupportedError(err)) {
      transactionsSupportedCache = false;
      return operation(null);
    }
    throw err;
  } finally {
    await session.endSession().catch(() => {});
  }
}

export function resetTransactionSupportCache(): void {
  transactionsSupportedCache = null;
}
