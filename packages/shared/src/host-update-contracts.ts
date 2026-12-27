export const HOST_UPDATE_PHASES = [
  'idle',
  'downloading',
  'staged',
  'error',
] as const;

export type HostUpdatePhase = (typeof HOST_UPDATE_PHASES)[number];

export const HOST_UPDATE_ACTIONS = [
  'cancel',
  'apply_and_restart',
  'dismiss_error',
] as const;

export type HostUpdateAction = (typeof HOST_UPDATE_ACTIONS)[number];

export interface HostUpdateState {
  readonly phase: HostUpdatePhase;
  readonly version: string | null;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number | null;
  readonly message: string | null;
  readonly releasePageUrl: string | null;
  readonly updatedAt: string;
}

export interface HostUpdateResponse {
  readonly state: HostUpdateState;
}

export interface HostUpdateActionRequest {
  readonly action: HostUpdateAction;
}

export interface HostUpdateActionResponse {
  readonly accepted: boolean;
}
