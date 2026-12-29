export const HOST_LAN_ACTIONS = ['enable', 'disable', 'dismiss_error'] as const;

export type HostLanAction = (typeof HOST_LAN_ACTIONS)[number];

export interface HostLanState {
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly restarting: boolean;
  readonly requiresPasswordSetup: boolean;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

export interface HostLanResponse {
  readonly state: HostLanState;
}

export interface HostLanActionRequest {
  readonly action: HostLanAction;
  readonly password?: string;
}

export interface HostLanActionResponse {
  readonly accepted: boolean;
}
