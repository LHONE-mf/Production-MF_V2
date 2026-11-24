import { bootstrap, connect, migrate, parseEnvironment, required } from './db.js'

async function run() {
  const [action, organization, login, name, ...workshops] = process.argv.slice(2)
  const environment = parseEnvironment(required('APP_ENV'))
  const db = connect(required('MIGRATION_DATABASE_URL'))
  try {
    if (action === 'migrate') {
      await migrate(db, environment, required('APP_DB_ROLE'))
      console.log(`Migrations ready (${environment})`)
    } else if (action === 'bootstrap' && organization && login && name && workshops.length) {
      if (!process.stdout.isTTY) throw new Error('Run bootstrap in a private terminal to receive the one-time password')
      const result = await bootstrap(db, environment, organization, login, name, workshops)
      console.log(`Organization ${result.organizationId}\nChief login ${result.login}\nTemporary password ${result.temporaryPassword}`)
    } else {
      throw new Error('Usage: admin migrate | admin bootstrap <organization> <login> <name> <workshop> [workshop...]')
    }
  } finally {
    await db.end()
  }
}

run().catch((error: Error) => {
  console.error(error.message)
  process.exitCode = 1
})
