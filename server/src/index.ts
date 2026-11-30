import { createServer } from "node:http";
import { createApp } from "./app";
import { env } from "./config/env";
import { configureSocketServer } from "./sockets/socketServer";
import { initializeOnlineGameSessions } from "./services/initializeOnlineGameSessions";
import { startOnlineGameTimeoutScheduler } from "./services/onlineGameTimeoutScheduler";
import { emitGameStateToRoom } from "./sockets/gameSocketHandler";

const app = createApp();
const server = createServer(app);

async function startServer() {
  await initializeOnlineGameSessions();
  const io = configureSocketServer(server);

  server.listen(env.port, () => {
    console.log(`Server running on port ${env.port}`);
    void startOnlineGameTimeoutScheduler((roomCode) =>
      emitGameStateToRoom(io, roomCode),
    )
      .then((stopScheduler) => server.once("close", stopScheduler))
      .catch((error: unknown) => {
        console.error("Failed to start online game timeout scheduler:", error);
      });
  });
}

void startServer().catch((error: unknown) => {
  console.error("Failed to initialize online game sessions:", error);
  process.exit(1);
});
