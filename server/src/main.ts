import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { buildApp } from './app.js'
import { connect, parseEnvironment, required } from './db.js'

const db = connect(required('DATABASE_URL'))
try {
  const runtime = await db.query<{ allowed: boolean }>(`
    SELECT current_user=$1 AND NOT has_schema_privilege(current_user,'public','CREATE') AS allowed`, [required('APP_DB_ROLE')])
  if (!runtime.rows[0]?.allowed) throw new Error('DATABASE_URL must authenticate as the restricted APP_DB_ROLE')
  const [key, cert] = await Promise.all([readFile(required('TLS_KEY_FILE')), readFile(required('TLS_CERT_FILE'))])
  const app = await buildApp({
    receiptWarningSeconds: process.env.RECEIPT_WARNING_SECONDS,
    db, environment: parseEnvironment(required('APP_ENV')), webOrigin: required('WEB_ORIGIN'),
    signingSecret: Buffer.from(required('APP_SECRET'), 'base64'), https: { key, cert, minVersion: 'TLSv1.2' },
    webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)), logger: true,
  })
  app.addHook('onClose', async () => { await db.end() })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => { void app.close() })
  }
  await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 3443) })
} catch (error) {
  await db.end()
  console.error(error instanceof Error ? error.message : 'Unable to start server')
  process.exitCode = 1
}
