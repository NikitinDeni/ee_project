import { createPool, migrate } from './db.js';

const pool = createPool(process.env.DATABASE_URL);
try {
  await migrate(pool);
  console.log('Database migrations applied.');
} catch (error) {
  console.error('Migration failed:', error.code ?? error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
