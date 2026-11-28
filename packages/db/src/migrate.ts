// @effect-migrated
import { fileURLToPath } from 'node:url';

/** Drizzle's migrations for the application database, applied by `SqlDatabase` when it opens. */
export const migrationsFolder = fileURLToPath(new URL('./migrations/', import.meta.url));
