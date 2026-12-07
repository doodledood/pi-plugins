// Runs the package's tests with an isolated TMPDIR cleaned up afterward so fake homes,
// temporary bot stores, locks, and worker sessions never leak across runs.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pi-bots-tests-"));
const args = [...process.execArgv, "--import", "tsx", "--test", "--test-timeout=60000", ...process.argv.slice(2)];
const env = { ...process.env, TMPDIR: dir };
delete env.PI_BOT_WORKER;
const child = spawn(process.execPath, args, { stdio: "inherit", env });

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  rmSync(dir, { recursive: true, force: true });
  throw error;
});
child.on("exit", (code, signal) => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(code ?? (signal ? 1 : 0));
});
