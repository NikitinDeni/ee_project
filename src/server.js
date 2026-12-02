import { createApp } from './app.js';
import { createPool, migrate } from './db.js';

const port = Number(process.env.PORT ?? 3000);
const pool = createPool(process.env.DATABASE_URL);
try {
  const app = createApp(pool, {
    password: process.env.ADMIN_PASSWORD,
    secure: process.env.NODE_ENV === 'production',
    publicBaseUrl: process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL
  });
  await migrate(pool);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log('Listening on 0.0.0.0:' + server.address().port);
  });
  server.on('error', async error => {
    console.error('Listen failed:', error.code ?? error.name);
    await pool.end();
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(async () => { await pool.end(); }));
  }
} catch (error) {
  console.error('Startup failed:', error.code ?? error.message);
  await pool.end();
  process.exitCode = 1;
}
