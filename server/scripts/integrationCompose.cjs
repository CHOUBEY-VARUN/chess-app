const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PROJECT = "chess-app-integration-test";
const SERVICE = "postgres";
const IMAGE = "postgres:17-alpine";
const DATABASE = "chess_app_test";
const USER = "chess_test";
const PASSWORD = "chess_test_only";
const PORT = "55432";
const COMPOSE_FILE = path.resolve(__dirname, "..", "compose.integration.yml");
const SERVER_DIRECTORY = path.resolve(__dirname, "..");
const EXPECTED_VOLUME = `${PROJECT}_chess_app_test_data`;
const EXPECTED_NETWORK = `${PROJECT}_default`;
const TEST_LABEL = "com.chess-app.integration-test";

function minimalDockerEnvironment(source = process.env) {
  const allowedNames = new Set([
    "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP",
    "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "DOCKER_CONFIG",
  ]);
  const environment = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowedNames.has(key.toUpperCase())) environment[key] = value;
  }
  return environment;
}

function runDocker(args, { allowFailure = false, timeout = 30_000 } = {}) {
  const command = process.platform === "win32" ? "docker.exe" : "docker";
  const result = spawnSync(command, args, {
    cwd: SERVER_DIRECTORY,
    env: minimalDockerEnvironment(),
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    timeout,
  });
  if (result.error) throw new Error(`Docker command could not start: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    throw new Error((result.stderr || result.stdout || "Docker command failed.").trim());
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function normalizePath(value) {
  const normalized = path.normalize(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function assertLocalDockerEndpoint(endpoint) {
  if (process.platform === "win32") {
    const localPipes = new Set([
      "npipe:////./pipe/docker_engine",
      "npipe:////./pipe/dockerDesktopLinuxEngine",
    ]);
    if (!localPipes.has(endpoint)) {
      throw new Error(`Refusing non-local or unrecognized Docker endpoint: ${endpoint}`);
    }
    return;
  }

  if (endpoint.startsWith("unix:///") && !endpoint.includes("/../")) {
    return;
  }
  throw new Error(`Refusing non-local or unrecognized Docker endpoint: ${endpoint}`);
}

function getLocalDockerContext() {
  if (process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) {
    throw new Error(
      "Refusing Docker operation while DOCKER_HOST or DOCKER_CONTEXT overrides are set; clear them and select a local Docker context.",
    );
  }

  const contextResult = runDocker(["context", "show"]);
  const context = contextResult.stdout.trim();
  if (!context) throw new Error("Docker did not report an active context.");

  const inspect = runDocker([
    "context", "inspect", context,
    "--format", "{{json .Endpoints.docker}}",
  ]);
  let endpoint;
  try {
    endpoint = JSON.parse(inspect.stdout.trim())?.Host;
  } catch {
    throw new Error("Could not verify the active Docker context endpoint.");
  }
  if (typeof endpoint !== "string") {
    throw new Error("Active Docker context has no Docker endpoint.");
  }
  assertLocalDockerEndpoint(endpoint);

  const info = runDocker([
    "--host", endpoint, "info", "--format", "{{.ID}}",
  ]);
  if (!info.stdout.trim()) throw new Error("Local Docker daemon identity was empty.");
  return { context, endpoint, daemonId: info.stdout.trim() };
}

function dockerArgs(endpoint, commandArgs) {
  assertLocalDockerEndpoint(endpoint);
  return [
    "--host", endpoint,
    ...commandArgs,
  ];
}

function expectedComposeArgs(endpoint, commandArgs) {
  return dockerArgs(endpoint, [
    "compose",
    "-p", PROJECT,
    "-f", COMPOSE_FILE,
    "--project-directory", SERVER_DIRECTORY,
    "--env-file", path.join(SERVER_DIRECTORY, ".env.integration.example"),
    ...commandArgs,
  ]);
}

function inspectContainer(endpoint, id) {
  const result = runDocker(dockerArgs(endpoint, ["inspect", id, "--format", "{{json .}}"]));
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    throw new Error("Docker returned invalid metadata for an integration container.");
  }
}

function assertExpectedContainer(container, { requireRunning = true } = {}) {
  const labels = container?.Config?.Labels ?? {};
  const configuredFiles = (labels["com.docker.compose.project.config_files"] ?? "")
    .split(",")
    .map(normalizePath);
  if (
    labels["com.docker.compose.project"] !== PROJECT ||
    labels["com.docker.compose.service"] !== SERVICE ||
    labels[TEST_LABEL] !== "true" ||
    configuredFiles.length !== 1 || configuredFiles[0] !== normalizePath(COMPOSE_FILE) ||
    normalizePath(labels["com.docker.compose.project.working_dir"] ?? "") !==
      normalizePath(SERVER_DIRECTORY) ||
    container?.Config?.Image !== IMAGE ||
    (requireRunning && container?.State?.Running !== true)
  ) {
    throw new Error(
      "Refusing to operate on a container that is not the configured integration-test PostgreSQL service.",
    );
  }

  const configuredEnv = new Map(
    (container.Config.Env ?? []).map((item) => {
      const separator = item.indexOf("=");
      return [item.slice(0, separator), item.slice(separator + 1)];
    }),
  );
  if (
    configuredEnv.get("POSTGRES_DB") !== DATABASE ||
    configuredEnv.get("POSTGRES_USER") !== USER ||
    configuredEnv.get("POSTGRES_PASSWORD") !== PASSWORD
  ) {
    throw new Error("Integration container database configuration did not match the test identity.");
  }

  const dataMount = (container.Mounts ?? []).find(
    (mount) => mount.Destination === "/var/lib/postgresql/data",
  );
  if (
    dataMount?.Type !== "volume" ||
    dataMount?.Name !== EXPECTED_VOLUME
  ) {
    throw new Error("Integration PostgreSQL is not using its dedicated Compose volume.");
  }

  if (requireRunning) {
    const mappings = container.NetworkSettings?.Ports?.["5432/tcp"] ?? [];
    if (mappings.length !== 1 || mappings[0].HostIp !== "127.0.0.1" || mappings[0].HostPort !== PORT) {
      throw new Error("Integration PostgreSQL does not have the expected loopback-only port binding.");
    }
  }
}

function getProjectContainerIds(endpoint) {
  const result = runDocker(dockerArgs(endpoint, [
    "ps", "--all", "--quiet", "--no-trunc",
    "--filter", `label=com.docker.compose.project=${PROJECT}`,
  ]));
  return result.stdout.split(/\r?\n/).map((id) => id.trim()).filter(Boolean);
}

function assertKnownProjectContainers(endpoint, ids) {
  if (ids.length > 1) {
    throw new Error("Refusing operation: the integration project has unexpected containers.");
  }
  for (const id of ids) {
    assertExpectedContainer(inspectContainer(endpoint, id), { requireRunning: false });
  }
}

function assertExpectedVolume(endpoint, required = false) {
  const listing = runDocker(dockerArgs(endpoint, [
    "volume", "ls", "--quiet", "--filter", `name=${EXPECTED_VOLUME}`,
  ]));
  const volumeNames = listing.stdout.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
  if (required && !volumeNames.includes(EXPECTED_VOLUME)) {
    throw new Error("Dedicated integration volume was not found.");
  }
  for (const name of volumeNames) {
    if (name !== EXPECTED_VOLUME) continue;
    const result = runDocker(dockerArgs(endpoint, [
      "volume", "inspect", name, "--format", "{{json .}}",
    ]));
    let volume;
    try {
      volume = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error("Docker returned invalid metadata for the integration volume.");
    }
    if (
      volume?.Name !== EXPECTED_VOLUME ||
      volume?.Labels?.["com.docker.compose.project"] !== PROJECT ||
      volume?.Labels?.["com.docker.compose.volume"] !== "chess_app_test_data" ||
      volume?.Labels?.[TEST_LABEL] !== "true"
    ) {
      throw new Error("Refusing to reuse an unverified volume with the integration volume name.");
    }
  }
}

function assertExpectedNetwork(endpoint, allowedContainerIds = [], required = false) {
  const listing = runDocker(dockerArgs(endpoint, [
    "network", "ls", "--quiet", "--filter", `name=${EXPECTED_NETWORK}`,
  ]));
  const networkIds = listing.stdout.split(/\r?\n/).map((id) => id.trim()).filter(Boolean);
  let found = false;
  for (const id of networkIds) {
    const result = runDocker(dockerArgs(endpoint, [
      "network", "inspect", id, "--format", "{{json .}}",
    ]));
    let network;
    try {
      network = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error("Docker returned invalid metadata for the integration network.");
    }
    if (network?.Name !== EXPECTED_NETWORK) continue;
    found = true;
    if (
      network?.Labels?.["com.docker.compose.project"] !== PROJECT ||
      network?.Labels?.["com.docker.compose.network"] !== "default" ||
      network?.Labels?.[TEST_LABEL] !== "true"
    ) {
      throw new Error("Refusing to reuse an unverified network with the integration network name.");
    }
    for (const attachedContainerId of Object.keys(network.Containers ?? {})) {
      if (!allowedContainerIds.includes(attachedContainerId)) {
        throw new Error("Refusing to operate on an integration network with unrelated containers attached.");
      }
    }
    if (required && allowedContainerIds.some((id) => !network.Containers?.[id])) {
      throw new Error("Integration container is not attached to its dedicated network.");
    }
  }
  if (required && !found) throw new Error("Dedicated integration network was not found.");
}

function verifyRunningIntegrationContainer(endpoint) {
  const ids = getProjectContainerIds(endpoint);
  if (ids.length !== 1) {
    throw new Error("Expected exactly one container in the dedicated integration-test project.");
  }
  const container = inspectContainer(endpoint, ids[0]);
  assertExpectedContainer(container);
  assertExpectedVolume(endpoint, true);
  assertExpectedNetwork(endpoint, [container.Id], true);
  return { endpoint, containerId: container.Id };
}

function getSystemIdentifierFromContainer(endpoint, containerId) {
  const result = runDocker(dockerArgs(endpoint, [
    "exec", containerId,
    // env -i also removes connection overrides from the container environment.
    "env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "PGCONNECT_TIMEOUT=5",
    "psql", "-XAtqw", "-h", "/var/run/postgresql", "-p", "5432",
    "-U", USER, "-d", DATABASE, "-v", "ON_ERROR_STOP=1",
    "-c", "SET statement_timeout = '5s'; SET lock_timeout = '3s'; SELECT system_identifier FROM pg_catalog.pg_control_system()",
  ]));
  const systemIdentifier = result.stdout.trim();
  if (!/^\d+$/.test(systemIdentifier)) {
    throw new Error("Expected Compose container returned no PostgreSQL system identifier.");
  }
  return systemIdentifier;
}

function verifyExpectedPostgresInstance() {
  // Pin the checked endpoint rather than re-resolving a mutable context name.
  const { endpoint } = getLocalDockerContext();
  const container = verifyRunningIntegrationContainer(endpoint);
  return {
    ...container,
    systemIdentifier: getSystemIdentifierFromContainer(endpoint, container.containerId),
  };
}

function executeComposeAction(action) {
  if (action !== "up" && action !== "down") {
    throw new Error("Expected Compose action 'up' or 'down'.");
  }
  const { endpoint } = getLocalDockerContext();
  const existingIds = getProjectContainerIds(endpoint);
  assertKnownProjectContainers(endpoint, existingIds);
  assertExpectedVolume(endpoint);
  assertExpectedNetwork(endpoint, existingIds);

  if (action === "down" && existingIds.length === 0) {
    console.log("No dedicated integration-test containers are running; nothing to stop.");
    return 0;
  }

  const args = action === "up"
    ? expectedComposeArgs(endpoint, ["up", "-d", "--wait", "--wait-timeout", "60", SERVICE])
    : expectedComposeArgs(endpoint, ["down"]);
  const result = runDocker(args, { allowFailure: true, timeout: action === "up" ? 300_000 : 60_000 });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    return result.status ?? 1;
  }

  if (action === "up") {
    const running = verifyRunningIntegrationContainer(endpoint);
    console.log(`Verified local integration PostgreSQL container ${running.containerId}.`);
  }
  return 0;
}

module.exports = {
  PROJECT,
  COMPOSE_FILE,
  minimalDockerEnvironment,
  assertLocalDockerEndpoint,
  expectedComposeArgs,
  assertExpectedContainer,
  getLocalDockerContext,
  verifyExpectedPostgresInstance,
  getSystemIdentifierFromContainer,
  verifyRunningIntegrationContainer,
  executeComposeAction,
};

if (require.main === module) {
  try {
    process.exitCode = executeComposeAction(process.argv[2]);
  } catch (error) {
    console.error(`Integration Compose operation refused or failed: ${error.message}`);
    process.exitCode = 1;
  }
}
