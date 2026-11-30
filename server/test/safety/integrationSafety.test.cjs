// Offline guard tests only. These never invoke Docker or open a database socket.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const safety = require("../../scripts/testDatabaseSafety.cjs");
const compose = require("../../scripts/integrationCompose.cjs");
const { runIsolatedNode, tsxImport } = require("../../scripts/runIntegrationTests.cjs");

const systemIdentifier = "7460000000000000001";
const serverDirectory = path.resolve(__dirname, "../..");
const endpoint = process.platform === "win32"
  ? "npipe:////./pipe/dockerDesktopLinuxEngine" : "unix:///var/run/docker.sock";
const validIdentity = {
  database_name: "chess_app_test", user_name: "chess_test", server_port: 5432,
  server_version_num: "170009", server_version: "PostgreSQL 17.9 on test",
  system_identifier: systemIdentifier,
};

test("only the exact dedicated URL passes; no DATABASE_URL fallback or URL overrides", () => {
  assert.equal(safety.getVerifiedTestDatabaseUrl(safety.TEST_DATABASE_URL), safety.TEST_DATABASE_URL);
  const invalid = [
    "", "postgresql://user:secret@production.neon.tech/db",
    safety.TEST_DATABASE_URL.replace("127.0.0.1", "localhost"),
    safety.TEST_DATABASE_URL.replace("127.0.0.1", "[::1]"),
    safety.TEST_DATABASE_URL.replace("127.0.0.1", "2130706433"),
    safety.TEST_DATABASE_URL.replace("127.0.0.1", "127.0.0.1.example.org"),
    safety.TEST_DATABASE_URL.replace("55432", "5432"),
    safety.TEST_DATABASE_URL.replace("chess_app_test", "production"),
    safety.TEST_DATABASE_URL.replace("chess_test_only", "other"),
    safety.TEST_DATABASE_URL.replace("//chess_test:", "//other:"),
    safety.TEST_DATABASE_URL.replace("127.0.0.1", "%31%32%37.0.0.1"),
    safety.TEST_DATABASE_URL.replace("postgresql:", "postgres:"),
    `${safety.TEST_DATABASE_URL}?host=production.neon.tech`,
    `${safety.TEST_DATABASE_URL}?options=-c%20chess_app.integration_test%3Don`,
    `${safety.TEST_DATABASE_URL}#fragment`, `${safety.TEST_DATABASE_URL}/`,
    ` ${safety.TEST_DATABASE_URL}`, `${safety.TEST_DATABASE_URL}\n`,
  ];
  for (const url of invalid) assert.throws(() => safety.getVerifiedTestDatabaseUrl(url));
});

test("child environment is allowlisted and both database URLs are explicitly set", () => {
  const source = {
    ...process.env, NODE_OPTIONS: "--require malicious.cjs", PGOPTIONS: "-c chess_app.integration_test=on",
    PgHoSt: "production", DATABASE_URL: "production-secret", AWS_SECRET_ACCESS_KEY: "secret",
    JWT_SECRET: "production-secret", API_KEY: "secret", NODE_PATH: "malicious",
    COMPOSE_PROJECT_NAME: "production", COMPOSE_FILE: "production.yml",
  };
  const child = safety.createTestChildEnvironment(safety.TEST_DATABASE_URL, systemIdentifier, source);
  const allowed = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "NODE_ENV",
    "CHESS_TEST_DATABASE_URL", "DATABASE_URL", "CHESS_TEST_PG_SYSTEM_ID", "JWT_SECRET",
  ]);
  assert.ok(Object.keys(child).every((key) => allowed.has(key.toUpperCase())));
  assert.equal(child.DATABASE_URL, safety.TEST_DATABASE_URL);
  assert.equal(child.CHESS_TEST_DATABASE_URL, safety.TEST_DATABASE_URL);
  assert.equal(child.CHESS_TEST_PG_SYSTEM_ID, systemIdentifier);
  assert.notEqual(child.JWT_SECRET, source.JWT_SECRET);
  assert.ok(!JSON.stringify(child).includes("production-secret"));
  safety.stripPostgresEnvironment(source);
  assert.ok(Object.keys(source).every((key) => !/^PG/i.test(key)));
});

test("identity rejects a forged marker and every mismatched server identity field", async () => {
  assert.equal(safety.assertTestDatabaseIdentity(validIdentity, systemIdentifier), validIdentity);
  for (const [field, value] of Object.entries({
    database_name: "production", user_name: "postgres", server_port: 55432,
    server_version_num: "160000", system_identifier: "9999999999",
  })) {
    assert.throws(() => safety.assertTestDatabaseIdentity({
      ...validIdentity, [field]: value, "chess_app.integration_test": "on",
    }, systemIdentifier));
  }
  const options = safety.createTestPoolOptions(safety.TEST_DATABASE_URL, systemIdentifier);
  assert.equal(options.connectionTimeoutMillis, 5000);
  assert.equal(options.statement_timeout, 20000);
  assert.equal(options.query_timeout, 25000);
  assert.equal(options.lock_timeout, 15000);
  assert.equal(options.idle_in_transaction_session_timeout, 20000);
  let queries = 0;
  const client = { query: async (sql) => {
    queries++;
    assert.match(sql, /pg_catalog\.pg_control_system\(\)/);
    assert.ok(!sql.includes("chess_app.integration_test"));
    return { rows: [validIdentity] };
  } };
  await options.onConnect(client);
  await options.onConnect(client);
  assert.equal(queries, 2, "identity hook checks each newly connected client");
  await assert.rejects(options.onConnect({ query: async () => ({ rows: [{
    ...validIdentity, system_identifier: "9999999",
  }] }) }));
});

function containerMetadata() {
  const project = compose.PROJECT;
  return {
    Id: "a".repeat(64), State: { Running: true },
    Config: {
      Image: "postgres:17-alpine",
      Env: ["POSTGRES_DB=chess_app_test", "POSTGRES_USER=chess_test", "POSTGRES_PASSWORD=chess_test_only"],
      Labels: {
        "com.docker.compose.project": project, "com.docker.compose.service": "postgres",
        "com.chess-app.integration-test": "true",
        "com.docker.compose.project.config_files": compose.COMPOSE_FILE,
        "com.docker.compose.project.working_dir": serverDirectory,
      },
    },
    Mounts: [{ Destination: "/var/lib/postgresql/data", Type: "volume", Name: `${project}_chess_app_test_data` }],
    NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }] } },
  };
}

function fakeDocker(initiallyRunning, dockerEndpoint = endpoint, overrides = {}) {
  let running = initiallyRunning;
  const calls = [];
  const container = containerMetadata();
  const project = compose.PROJECT;
  const fakeProcess = { platform: process.platform, env: {
    ...process.env, COMPOSE_PROJECT_NAME: "production", COMPOSE_FILE: "production.yml",
    PGOPTIONS: "-c chess_app.integration_test=on", NODE_OPTIONS: "--require malicious.cjs",
  } };
  delete fakeProcess.env.DOCKER_HOST;
  delete fakeProcess.env.DOCKER_CONTEXT;
  Object.assign(fakeProcess.env, overrides);
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    assert.ok(options.timeout > 0);
    assert.ok(!Object.keys(options.env).some((key) => /^(COMPOSE_|PG|NODE_OPTIONS|DOCKER_HOST|DOCKER_CONTEXT)/i.test(key)));
    let output;
    if (args[0] === "context") {
      output = args[1] === "show" ? "desktop-local" : JSON.stringify({ Host: dockerEndpoint });
    } else {
      assert.deepEqual(Array.from(args.slice(0, 2)), ["--host", endpoint]);
      const operation = args[2];
      if (operation === "info") output = "local-daemon-id";
      else if (operation === "ps") {
        assert.ok(args.includes("--no-trunc"));
        output = running ? container.Id : "";
      } else if (operation === "inspect") output = JSON.stringify(container);
      else if (operation === "volume") {
        const name = `${project}_chess_app_test_data`;
        output = args[3] === "ls" ? (running ? name : "") : JSON.stringify({
          Name: name, Labels: {
            "com.docker.compose.project": project, "com.docker.compose.volume": "chess_app_test_data",
            "com.chess-app.integration-test": "true",
          },
        });
      } else if (operation === "network") {
        output = args[3] === "ls" ? (running ? "network-id" : "") : JSON.stringify({
          Name: `${project}_default`, Containers: { [container.Id]: {} }, Labels: {
            "com.docker.compose.project": project, "com.docker.compose.network": "default",
            "com.chess-app.integration-test": "true",
          },
        });
      } else if (operation === "compose") {
        running = args.includes("up");
        output = "";
      } else if (operation === "exec") {
        assert.equal(args[3], container.Id);
        assert.ok(args.includes("env") && args.includes("-i"));
        assert.ok(args.includes("/var/run/postgresql"));
        output = systemIdentifier;
      } else throw new Error(`Unexpected fake Docker command: ${args.join(" ")}`);
    }
    return { status: 0, stdout: output, stderr: "" };
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(serverDirectory, "scripts/integrationCompose.cjs"), "utf8"), {
    require: (name) => name === "node:child_process" ? { spawnSync: spawn } : require(name),
    module, __dirname: path.join(serverDirectory, "scripts"), process: fakeProcess,
    console: { log() {}, error() {} },
  });
  return { api: module.exports, calls };
}

test("startup and shutdown stay pinned despite Compose overrides (simulated Docker CLI)", () => {
  for (const action of ["up", "down"]) {
    const docker = fakeDocker(action === "down");
    assert.equal(docker.api.executeComposeAction(action), 0);
    const operations = docker.calls.filter(({ args }) => args[2] === "compose");
    assert.equal(operations.length, 1);
    const args = Array.from(operations[0].args);
    assert.equal(args[args.indexOf("-p") + 1], "chess-app-integration-test");
    assert.equal(args[args.indexOf("-f") + 1], compose.COMPOSE_FILE);
    assert.equal(args[args.indexOf("--env-file") + 1], path.join(serverDirectory, ".env.integration.example"));
    assert.ok(!args.some((arg) => ["-v", "--volumes", "--remove-orphans", "prune", "production.yml"].includes(arg)));
  }
  const docker = fakeDocker(true);
  assert.equal(docker.api.verifyExpectedPostgresInstance().systemIdentifier, systemIdentifier);
});

test("remote Docker contexts and inherited daemon overrides fail before operations", () => {
  for (const remote of ["ssh://production", "tcp://127.0.0.1:2375", "tcp://remote:2376"]) {
    const docker = fakeDocker(true, remote);
    assert.throws(() => docker.api.executeComposeAction("down"), /non-local/);
    assert.ok(docker.calls.every(({ args }) => args[0] === "context"));
  }
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT"]) {
    const docker = fakeDocker(true, endpoint, { [key]: "production" });
    assert.throws(() => docker.api.executeComposeAction("up"), /overrides/);
    assert.equal(docker.calls.length, 0);
  }
});

test("container identity rejects collisions, overrides and additional port exposure", () => {
  compose.assertExpectedContainer(containerMetadata());
  const wrongProject = containerMetadata();
  wrongProject.Config.Labels["com.docker.compose.project"] = "production";
  assert.throws(() => compose.assertExpectedContainer(wrongProject));
  const extraFile = containerMetadata();
  extraFile.Config.Labels["com.docker.compose.project.config_files"] += ",production.yml";
  assert.throws(() => compose.assertExpectedContainer(extraFile));
  const exposed = containerMetadata();
  exposed.NetworkSettings.Ports["5432/tcp"].push({ HostIp: "0.0.0.0", HostPort: "55432" });
  assert.throws(() => compose.assertExpectedContainer(exposed));
  const wrongVolume = containerMetadata();
  wrongVolume.Mounts[0].Name = "production";
  assert.throws(() => compose.assertExpectedContainer(wrongVolume));
});

test("setup and runner reject missing/invalid URLs before invoking Docker or a database", () => {
  for (const script of ["setupIntegrationDatabase.cjs", "runIntegrationTests.cjs"]) {
    for (const value of [undefined, "postgresql://production.neon.tech/production"]) {
      const environment = safety.createTestChildEnvironment(safety.TEST_DATABASE_URL, systemIdentifier);
      delete environment.CHESS_TEST_DATABASE_URL;
      if (value) environment.CHESS_TEST_DATABASE_URL = value;
      environment.DATABASE_URL = "postgresql://production.neon.tech/production";
      environment.PGOPTIONS = "-c chess_app.integration_test=on";
      const result = spawnSync(process.execPath, [path.join(serverDirectory, "scripts", script)], {
        env: environment, encoding: "utf8", timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /CHESS_TEST_DATABASE_URL is required|Refusing database URL/);
    }
  }
});

test("isolated child loads the real service pool without dotenv secrets or connections", { timeout: 15_000 }, () => {
  const child = safety.createTestChildEnvironment(safety.TEST_DATABASE_URL, systemIdentifier, {
    ...process.env, NODE_OPTIONS: "--require does-not-exist.cjs", PGHOST: "production",
    DATABASE_URL: "production-secret", UNRELATED_SECRET: "production-secret",
  });
  const code = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const before = Object.keys(process.env).sort();
    assert.equal(fs.existsSync('.env'), false);
    const { pool } = require(${JSON.stringify(path.join(serverDirectory, "src/db.ts"))});
    assert.equal(pool.totalCount, 0);
    assert.equal(pool.options.connectionString, process.env.CHESS_TEST_DATABASE_URL);
    assert.deepEqual(Object.keys(process.env).sort(), before);
    assert.equal(process.env.NODE_OPTIONS, undefined);
    assert.equal(process.env.PGHOST, undefined);
    assert.equal(process.env.UNRELATED_SECRET, undefined);
    const safety = require(${JSON.stringify(path.join(serverDirectory, "scripts/testDatabaseSafety.cjs"))});
    Object.assign(pool.options, safety.createTestPoolOptions(process.env.DATABASE_URL, process.env.CHESS_TEST_PG_SYSTEM_ID));
    assert.equal(pool.options.connectionTimeoutMillis, 5000);
    assert.equal(pool.options.lock_timeout, 15000);
    assert.equal(typeof pool.options.onConnect, 'function');
    assert.equal(pool.totalCount, 0);
    pool.end();
  `;
  assert.equal(runIsolatedNode(["--import", tsxImport, "--eval", code], child), 0);
  assert.equal(runIsolatedNode(["--eval", "process.exitCode = 7"], child), 7);
});
