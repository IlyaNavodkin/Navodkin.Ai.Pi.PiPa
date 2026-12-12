export interface ProfileBackupRequest {
  type: 'profile.backup.snapshot';
  directory: string;
}

export interface ProfileSnapshot {
  kind: 'profile_snapshot';
  schemaVersion: number;
}

export function isProfileBackupRequest(value: unknown): value is ProfileBackupRequest {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    'type' in value && value.type === 'profile.backup.snapshot' && 'directory' in value &&
    typeof value.directory === 'string' && value.directory.length > 0 && value.directory.length <= 32_767 && !value.directory.includes('\0');
}
