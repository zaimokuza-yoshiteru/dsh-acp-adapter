/** Global disk usage and the last explicitly requested lossless maintenance operation. */
export interface AcpStorageView {
  readonly bytes: number
  readonly state:
    'idle' | 'scheduled' | 'completed' | 'busy' | 'insufficient-space' | 'reclaim-pending' | 'damaged' | 'failed'
  readonly reclaimedBytes: number
}
