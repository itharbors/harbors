import { join } from 'node:path'
import { runAgentCommand } from '../../cli/cmd-agent/index.js'

// Exercise the same offline package path as a developer's clean installation.
export async function installTestAgent(harborHome: string, id: 'codex' | 'claude' | 'antigravity') {
  const out = join(harborHome, id + '.harbor-agent')
  const packed = await runAgentCommand({
    subcommand: 'pack', positionals: [join(process.cwd(), 'agent-adapters', id + '-adapter')],
    flags: { out }, json: true, harborHome
  })
  if (packed.exitCode) throw new Error(JSON.stringify(packed.error))
  const installed = await runAgentCommand({
    subcommand: 'install', positionals: [out], flags: {}, json: true, harborHome
  })
  if (installed.exitCode) throw new Error(JSON.stringify(installed.error))
}
