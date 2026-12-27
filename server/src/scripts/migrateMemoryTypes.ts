import path from 'path';
import { database } from '../config/database.ts';
import { remapLegacyMemoryType, runMemoryTypeMigration } from '../services/memoryTypeMigration.ts';

export { remapLegacyMemoryType, runMemoryTypeMigration };

// Standalone CLI execution guard (safe against CJS bundling where require.main === module is true for the bundle)
const entryFile = process.argv[1] ? path.basename(process.argv[1]) : '';
const isDirectRun =
  entryFile === 'migrateMemoryTypes.ts' ||
  entryFile === 'migrateMemoryTypes.js' ||
  entryFile === 'migrateMemoryTypes.cjs';

if (isDirectRun) {
  (async () => {
    try {
      await database.connect();
      const res = await runMemoryTypeMigration();
      console.log(`Migration complete. Migrated ${res.migrated} memory records.`);
      await database.disconnect();
      process.exit(0);
    } catch (err) {
      console.error('Migration failed:', err);
      await database.disconnect().catch(() => {});
      process.exit(1);
    }
  })();
}
