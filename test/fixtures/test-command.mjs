// Harmless fixed-argv fixture for offline configured-command tests.
import { appendFileSync } from "node:fs";

const [logPath, mode, ...args] = process.argv.slice(2);
if (!logPath) process.stderr.write("missing log path\n"), process.exit(96);
appendFileSync(logPath, `${JSON.stringify({ mode, args, cwd: process.cwd(), pid: process.pid })}\n`, { mode: 0o600 });

if (mode === "echo") {
  process.stdout.write(`command-ok:${args.join(",")}\n`);
} else if (mode === "fail") {
  process.stderr.write("synthetic-error\n");
  process.exit(7);
} else if (mode === "empty") {
  // no output on purpose
} else if (mode === "secret") {
  process.stdout.write(`leaked=${args.join(",")}\n`);
} else if (mode === "credentials") {
  process.stdout.write([
    "plain-ok",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "access_token=TOK-SECRET-111",
    JSON.stringify({ refresh_token: "REFRESH-SECRET-222", api_key: "APIKEY-SECRET-333" }),
    "X-Api-Key: HEADER-SECRET-444",
    "https://example.invalid/cb?token=QUERY-SECRET-555&ok=1",
    "Basic dXNlcjpwYXNz",
    "Basic EPS: 1.23",
    "Basic Analysis",
  ].join("\n") + "\n");
} else if (mode === "leaky-fail") {
  process.stdout.write(`OUTPART-TOKEN ${args.join(",")}\n`);
  process.stderr.write(`ERRPART-TOKEN ${args.join(",")}\n`);
  process.exit(9);
} else if (mode === "leaky-sleep") {
  process.stdout.write(`OUTPART-TOKEN ${args.join(",")}\n`);
  process.stderr.write(`ERRPART-TOKEN ${args.join(",")}\n`);
  setTimeout(() => {}, 10_000);
} else if (mode === "stderr-success") {
  process.stdout.write(`GOOD-${args.join(",")}\n`);
  process.stderr.write(`STDERR-MUST-NOT-APPEAR-${args.join(",")}\n`);
} else if (mode === "leaky-large") {
  process.stdout.write(`${args.join(",")}${"x".repeat(4096)}\n`);
  process.stderr.write(`ERRPART-TOKEN ${args.join(",")}\n`);
} else if (mode === "large") {
  process.stdout.write("x".repeat(Number(args[0] ?? 1000)));
} else if (mode === "sleep") {
  setTimeout(() => process.stdout.write("late\n"), Number(args[0] ?? 10_000));
} else if (mode === "pid-sleep") {
  setTimeout(() => {}, 60_000);
} else {
  process.stderr.write("unknown mode\n");
  process.exit(98);
}
