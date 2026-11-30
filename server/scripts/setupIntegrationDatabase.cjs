const fs = require("node:fs/promises");
const path = require("node:path");
const {
  connectToVerifiedTestDatabase,
  getVerifiedTestDatabaseUrl,
  stripPostgresEnvironment,
} = require("./testDatabaseSafety.cjs");
const { verifyExpectedPostgresInstance } = require("./integrationCompose.cjs");

async function main() {
  const connectionString = getVerifiedTestDatabaseUrl();
  stripPostgresEnvironment();
  delete process.env.DATABASE_URL;

  // Read the system identifier directly inside the verified Compose container
  // before opening the host connection or applying any schema SQL.
  const expected = verifyExpectedPostgresInstance();
  const pool = await connectToVerifiedTestDatabase(
    connectionString,
    expected.systemIdentifier,
  );
  try {
    const schemaPath = path.join(__dirname, "..", "db", "schema.sql");
    const schemaSql = await fs.readFile(schemaPath, "utf8");
    await pool.query(schemaSql);
    console.log("Existing schema applied to verified local chess_app_test database.");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("Integration database setup refused or failed:", error.message);
  process.exitCode = 1;
});
