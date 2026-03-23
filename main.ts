import { IPCServer } from "./src/server.ts";

if (import.meta.main) {
  console.log("[MisExtender] Booting Deno IPC server...");
  const server = new IPCServer();

  Deno.addSignalListener("SIGINT", () => {
    void server.stop();
  });
  Deno.addSignalListener("SIGTERM", () => {
    void server.stop();
  });

  await server.start();
}
