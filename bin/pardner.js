#!/usr/bin/env node
// Node marks node:sqlite experimental; that warning is not Pardner output, so it is dropped before the CLI loads.
// The CLI is imported dynamically because static imports are hoisted above this filter.
const emitWarning = process.emitWarning
process.emitWarning = (warning, ...rest) => {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type ?? warning?.name
  if (type === 'ExperimentalWarning' && /SQLite/.test(String(warning?.message ?? warning))) return
  return emitWarning.call(process, warning, ...rest)
}
const args = process.argv.slice(2)
const isPlainHelp = args.length === 1 && (args[0] === '--help' || args[0] === 'help')
const isJsonHelp = args.length === 2 && args.includes('--json') && (args.includes('--help') || args.includes('help'))
if (isPlainHelp || isJsonHelp) {
  const { HELP } = await import('../lib/cli-help.js')
  process.stdout.write(isJsonHelp ? `${JSON.stringify({ success: true, help: HELP })}\n` : HELP)
} else {
  const { runCommand } = await import('../lib/cli.js')
  const { WAIT_TIMEOUT_EXIT_CODE } = await import('../lib/board-version.js')

  try {
    const result = await runCommand(args)
    if (result.reason === 'timeout') process.exitCode = WAIT_TIMEOUT_EXIT_CODE
    // Help and listings are text for people; --json prints the result as data, without the listing text.
    if ((result.help || result.listing) && !args.includes('--json')) process.stdout.write(result.help ?? result.listing)
    else {
      const { listing, ...data } = result
      process.stdout.write(`${JSON.stringify({ success: true, ...data })}\n`)
    }
    for (const warning of result.warnings ?? []) process.stderr.write(`Warning: ${warning.message}\n`)
  } catch (caught) {
    const { explainFailure } = await import('../lib/cli-errors.js')
    const error = explainFailure(caught, args)
    const result = { success: false, error: { code: error.code ?? 'INTERNAL_ERROR', message: error.message, details: error.details ?? null } }
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.stderr.write(`${result.error.code}: ${result.error.message}\n`)
    process.exitCode = 1
  }
}
