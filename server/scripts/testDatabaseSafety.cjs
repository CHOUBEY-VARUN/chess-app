const { Pool } = require("pg");

const TEST_DATABASE_URL =
  "postgresql://chess_test:chess_test_only@127.0.0.1:55432/chess_app_test";
const TEST_DATABASE = "chess_app_test";
const TEST_USER = "chess_test";
const TEST_SERVER_PORT = 5432;
const TEST_POSTGRES_MAJOR = 17;

function getVerifiedTestDatabaseUrl(value = process.env.CHESS_TEST_DATABASE_URL) {
  if (!value) {
    throw new Error(
      "CHESS_TEST_DATABASE_URL is required; DATABASE_URL is never used for integration tests.",
    );
  }
  if (value !== TEST_DATABASE_URL) {
    throw new Error(
      "Refusing database URL: use the exact dedicated loopback integration-test URL from .env.integration.example.",
    );
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("CHESS_TEST_DATABASE_URL must be a valid PostgreSQL URL.");
  }
  if (
    url.href !== TEST_DATABASE_URL ||
    url.protocol !== "postgresql:" ||
    url.hostname !== "127.0.0.1" ||
    url.port !== "55432" ||
    url.pathname !== "/chess_app_test" ||
    url.username !== "chess_test" ||
    url.password !== "chess_test_only" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Refusing non-canonical integration-test database URL.");
  }
  return TEST_DATABASE_URL;
}

function stripPostgresEnvironment(target = process.env) {
  for (const key of Object.keys(target)) {
    if (/^PG/i.test(key)) delete target[key];
  }
}

function createTestChildEnvironment(connectionString, systemIdentifier, source = process.env) {
  connectionString = getVerifiedTestDatabaseUrl(connectionString);
  if (!/^\d+$/.test(systemIdentifier ?? "")) throw new Error("Verified system identifier is required.");
  const allowed = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP",
  ]);
  const child = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key.toUpperCase())) child[key] = value;
  }
  child.NODE_ENV = "test";
  child.CHESS_TEST_DATABASE_URL = connectionString;
  child.DATABASE_URL = connectionString;
  child.CHESS_TEST_PG_SYSTEM_ID = systemIdentifier;
  child.JWT_SECRET = "integration-tests-only";
  return child;
}

function assertTestDatabaseIdentity(identity, expectedSystemIdentifier) {
  const serverVersionNumber = Number(identity?.server_version_num);
  const majorVersion = Math.floor(serverVersionNumber / 10_000);
  if (
    identity?.database_name !== TEST_DATABASE ||
    identity?.user_name !== TEST_USER ||
    Number(identity?.server_port) !== TEST_SERVER_PORT ||
    majorVersion !== TEST_POSTGRES_MAJOR ||
    identity?.system_identifier !== expectedSystemIdentifier ||
    !/^\d+$/.test(String(identity?.system_identifier ?? ""))
  ) {
    throw new Error(
      "Connected PostgreSQL identity did not match the verified Compose PostgreSQL instance; refusing to continue.",
    );
  }
  return identity;
}

async function verifyPoolIdentity(pool, expectedSystemIdentifier) {
  const result = await pool.query(`
    SELECT current_database() AS database_name,
           current_user AS user_name,
           inet_server_port() AS server_port,
           current_setting('server_version_num') AS server_version_num,
           version() AS server_version,
           (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier
  `);
  const identity = assertTestDatabaseIdentity(
    result.rows[0],
    expectedSystemIdentifier,
  );
  if (!String(identity.server_version).startsWith(`PostgreSQL ${TEST_POSTGRES_MAJOR}.`)) {
    throw new Error("Connected PostgreSQL version string did not match the expected major version.");
  }
  return identity;
}

function createTestPoolOptions(connectionString, systemIdentifier) {
  connectionString = getVerifiedTestDatabaseUrl(connectionString);
  if (!/^\d+$/.test(systemIdentifier ?? "")) throw new Error("Verified system identifier is required.");
  return {
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
    query_timeout: 25_000,
    lock_timeout: 15_000,
    idle_in_transaction_session_timeout: 20_000,
    application_name: "chess-app-integration-test",
    // pg-pool awaits this hook before exposing each new connection, including
    // replacements. A single successful query must not bless future connections.
    onConnect: (client) => verifyPoolIdentity(client, systemIdentifier),
  };
}

async function connectToVerifiedTestDatabase(connectionString, systemIdentifier) {
  stripPostgresEnvironment();
  const pool = new Pool(createTestPoolOptions(connectionString, systemIdentifier));

  try {
    await verifyPoolIdentity(pool, systemIdentifier);
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}

module.exports = {
  TEST_DATABASE_URL,
  getVerifiedTestDatabaseUrl,
  stripPostgresEnvironment,
  createTestChildEnvironment,
  createTestPoolOptions,
  assertTestDatabaseIdentity,
  verifyPoolIdentity,
  connectToVerifiedTestDatabase,
};
