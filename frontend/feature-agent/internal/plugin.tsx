import { resourceHost } from '@harbor/contracts'
import { useEffect } from 'react'
import type {
  SettingSection,
  ShellOverlay,
  ShellOverlayContext
} from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useDefaults } from '../../state-settings/index.js'
import { AgentLauncher } from './AgentLauncher.js'
import { AgentsEntry, AgentsPage } from './AgentsPage.js'
import './agent.css'


function AgentExternalImportOverlay({ ctx }: { readonly ctx: ShellOverlayContext }) {
  const workspaceId = useAgentsStore((s) => s.importModalWorkspaceId)
  const closeExternalImport = useAgentsStore((s) => s.closeExternalImport)
  const loadCatalog = useAgentsStore((s) => s.loadCatalog)
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)
  const pluginsByHost = useAgentsStore((s) => s.pluginsByHost)

  const workspace = workspaceId
    ? ctx.workspaces.find((w) => w.workspaceId === workspaceId)
    : undefined
  const host = resourceHost(workspaceId)
  const remoteDefaults = useDefaults(
    workspace && host ? ctx.connectionKey : '',
    host
  )

  useEffect(() => {
    if (!workspace) return
    void loadCatalog()
    void loadPlugins(host)
  }, [workspace, host, loadCatalog, loadPlugins])

  if (!workspace) return null

  const remoteCatalog = host
    ? (pluginsByHost[host]?.snapshot?.catalog ?? remoteDefaults.catalog)
    : undefined

  return (
    <AgentLauncher
      key={workspace.workspaceId}
      remoteCatalog={remoteCatalog}
      workspace={
        ctx.hasConfiguredPeers
          ? { ...workspace, name: `${workspace.name} · ${ctx.hostLabel(workspace.workspaceId)}` }
          : workspace
      }
      open={Boolean(workspaceId)}
      connected={Boolean(ctx.connectionKey)}
      nowMs={ctx.nowMs}
      supports={ctx.supports}
      onClose={closeExternalImport}
      onCreated={(session) => {
        closeExternalImport()
        ctx.onProjectSessionCreated(session)
      }}
    />
  )
}

export const agentPlugin = {
  id: 'harbor.agent',
  label: 'prefs.agentGroup' as const,
  required: true,
  panels: [],
  settings: [] satisfies SettingSection[],
  overlays: [
    {
      id: 'agent.external-import',
      render: (ctx) => <AgentExternalImportOverlay ctx={ctx} />
    }
  ] satisfies ShellOverlay[]
} as const

export const usagePlugin = {
  id: 'harbor.usage',
  label: 'quota.buttonAria',
  panels: [],
  page: { placement: 'footer', Entry: AgentsEntry, View: AgentsPage }
} as const
