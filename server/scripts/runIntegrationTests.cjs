const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const {
  connectToVerifiedTestDatabase,
  createTestChildEnvironment,
  getVerifiedTestDatabaseUrl,
} = require("./testDatabaseSafety.cjs");
const { verifyExpectedPostgresInstance } = require("./integrationCompose.cjs");

function runIsolatedNode(args, childEnv) {
  // dotenv.config() in the unchanged production env module reads cwd/.env.
  // An empty cwd prevents it from importing server/.env after sanitization.
  const childDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "chess-integration-"));
  try {
    const result = spawnSync(process.execPath, args, {
      cwd: childDirectory,
      env: childEnv,
      stdio: "inherit",
      timeout: 120_000,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    // Only remove the empty directory we created, never recurse into user data.
    fs.rmdirSync(childDirectory);
  }
}

const tsxImport = pathToFileURL(require.resolve("tsx")).href;

async function main() {
  const connectionString = getVerifiedTestDatabaseUrl();
  const expected = verifyExpectedPostgresInstance();
  const verifiedPool = await connectToVerifiedTestDatabase(
    connectionString,
    expected.systemIdentifier,
  );
  await verifiedPool.end();

  const testDirectory = path.join(__dirname, "..", "test", "integration");
  const testFiles = fs.readdirSync(testDirectory)
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => path.join(testDirectory, file));
  if (testFiles.length === 0) {
    throw new Error("No integration test files were found.");
  }
  const args = ["--import", tsxImport, "--test", "--test-concurrency=1", ...testFiles];

  // The child receives only the verified database URL and runtime essentials;
  // no PG*, NODE_OPTIONS, Docker overrides, or unrelated secrets are inherited.
  const childEnv = createTestChildEnvironment(
    connectionString,
    expected.systemIdentifier,
  );

  process.exitCode = runIsolatedNode(args, childEnv);
}

module.exports = { runIsolatedNode, tsxImport };

if (require.main === module) {
  main().catch((error) => {
    console.error("Integration tests refused or failed to start:", error.message);
    process.exitCode = 1;
  });
}
