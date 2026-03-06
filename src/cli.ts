import { runSetup } from "./setup";

async function main(argv: string[]) {
  const command = argv[2];
  if (command !== "setup") {
    throw new Error("Only the setup command is currently supported");
  }

  const result = await runSetup();
  process.stdout.write(`Context Packer config written.\n`);
  process.stdout.write(JSON.stringify(result.config, null, 2));
  process.stdout.write("\n");
}

main(process.argv).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
