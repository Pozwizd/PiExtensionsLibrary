#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  process.stdout.write(`Usage: pi-stage

Start the Stage web interface for the current working directory.
Uses the installed Pi SDK and Pi settings. Stop with Ctrl+C.

Options:
  -h, --help       Show this help
  -v, --version    Show package version

Environment:
  STAGE_CWD        Override the working directory
  STAGE_PORT       Preferred port (default: 31415)
  STAGE_OPEN=0     Do not open a browser automatically
  STAGE_SESSION   Resume a file from this project's Pi store (stop its console first)
  PI_CLI          Path to the installed Pi CLI for SDK discovery
`);
} else if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  process.stdout.write(`pi-stage (${pkg.name}) ${pkg.version}\n`);
} else if (args.length) {
  process.stderr.write('Unsupported arguments. Run pi-stage --help.\n');
  process.exitCode = 2;
} else {
  // Never chdir to this package: project discovery must use the caller's cwd.
  try { await import('./host.mjs'); }
  catch (error) {
    process.stderr.write(`pi-stage: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
