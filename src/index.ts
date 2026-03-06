import { createApp } from "./app";
import { loadConfig } from "./config";

async function main() {
  const config = loadConfig(process.env);
  const app = createApp({ config });

  const server = app.listen(config.port, () => {
    process.stdout.write(`context-packer listening on :${config.port}\n`);
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Startup failed: ${message}\n`);
  process.exit(1);
});
