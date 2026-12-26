/** Workspace identity, environment order and live session membership vary independently. */
export interface TransferWorkspace {
  id: string
  directories: [string, ...string[]]
  sessionIds: string[]
}

export function transferWorkspaces(rows: TransferWorkspace[], archivedSessionIds: string[] = []) {
  const environmentId = (id: string) => 'env-' + id
  const environment = (id: string) => rows.find((row) => environmentId(row.id) === id)
  return {
    archivedSessionIds,
    resolveBySession(sessionId: string) {
      const row = rows.find((item) => item.sessionIds.includes(sessionId))
      return row && { id: row.id, defaultEnvironmentId: environmentId(row.id) }
    },
    environments: {
      get(id: string) {
        const row = environment(id)
        return row && { id, resources: row.directories.map((path) => ({ kind: 'dir', path })) }
      },
      mainDirectory: (id: string) => environment(id)!.directories[0],
    },
  }
}
