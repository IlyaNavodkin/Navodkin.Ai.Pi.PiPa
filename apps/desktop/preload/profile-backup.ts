export type ProfileBackupActionResult =
  | { status: 'created' | 'restored'; path: string; files: number }
  | { status: 'cancelled' }
  | { status: 'error'; message: string }
