export const OFFICE_SIDECAR_ERROR_CODES = [
  'port-in-use',
  'cert-failed',
  'wef-install-failed',
  'office-access-blocked',
  'office-setup-timeout',
  'spawn-timeout',
  'child-crashed',
  'unknown',
] as const;

export type OfficeSidecarErrorCode = (typeof OFFICE_SIDECAR_ERROR_CODES)[number];

export function isOfficeInstallFailureCode(code: string | undefined): boolean {
  return code === 'wef-install-failed' || code === 'office-access-blocked' || code === 'office-setup-timeout';
}
