import pg from "pg";

// Runs after migrations, before the server starts. RLS requires a separate
// restricted runtime role because the database owner bypasses RLS on owned
// tables. Docker creates the role from APP_DATABASE_URL credentials; NixOS
// pre-provisions its role for passwordless peer authentication.
//
// Optional: if APP_DATABASE_URL isn't set, this is a no-op — the app falls
// back to DATABASE_URL (src/db/index.ts) and behaves exactly as before RLS
// existed, just without any enforcement.
//
// Reapplies grants on startup and sets default privileges for future migrations.

const APP_DATABASE_URL = process.env.APP_DATABASE_URL;

if (!APP_DATABASE_URL) {
  console.log("APP_DATABASE_URL not set — skipping restricted app role setup.");
  console.log("The app will connect via DATABASE_URL, which RLS policies do not restrict.");
  process.exit(0);
}

if (!process.env.DATABASE_URL) {
  console.error("ERROR: DATABASE_URL is not set — needed (as the admin/owner role) to provision the app role.");
  process.exit(1);
}

let appUser, appPassword, peer;
try {
  const parsed = new URL(APP_DATABASE_URL);
  appUser = decodeURIComponent(parsed.username);
  appPassword = decodeURIComponent(parsed.password);
  peer = !appPassword && parsed.searchParams.get("host")?.startsWith("/");
  if (!appUser || (!appPassword && !peer)) throw new Error("missing username or password");
} catch (err) {
  console.error(`ERROR: invalid APP_DATABASE_URL credentials: ${err.message}`);
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 10_000,
});

try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: [role] } = await client.query(
      `SELECT rolcanlogin AND NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
         AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid) AS restricted
       FROM pg_roles WHERE rolname = $1`,
      [appUser],
    );
    if (peer) {
      if (!role?.restricted || appUser === client.user) {
        throw new Error("The pre-provisioned socket app role must be a separate, restricted login.");
      }
    } else if (!role) {
      await client.query(
        `CREATE ROLE ${client.escapeIdentifier(appUser)} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${client.escapeLiteral(appPassword)}`,
      );
      console.log(`Created restricted app role: ${appUser}`);
    } else {
      // Always re-set the password so a rotated POSTGRES_PASSWORD takes
      // effect without a manual step — this role has no other secrets.
      await client.query(
        `ALTER ROLE ${client.escapeIdentifier(appUser)} WITH PASSWORD ${client.escapeLiteral(appPassword)}`,
      );
    }

    await client.query(`GRANT USAGE ON SCHEMA public TO ${client.escapeIdentifier(appUser)}`);
    await client.query(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO ${client.escapeIdentifier(appUser)}`);
    await client.query(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO ${client.escapeIdentifier(appUser)}`);
    // Covers tables/sequences created by *future* migrations, which run as
    // whatever role owns DATABASE_URL — without this, every new migration
    // would need a matching update here.
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON TABLES TO ${client.escapeIdentifier(appUser)}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL PRIVILEGES ON SEQUENCES TO ${client.escapeIdentifier(appUser)}`,
    );

    await client.query("COMMIT");
    console.log(`Restricted app role ready: ${appUser}`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
} catch (err) {
  console.error(`ERROR: failed to provision app role: ${err.message}`);
  process.exit(1);
} finally {
  await pool.end();
}
