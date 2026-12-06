import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { vi } from 'vitest';
import { setupMswServer } from '@mindstone/mcp-test-harness';

export const mswServer = setupMswServer();

export function failCredentialSave(): () => void {
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw Object.assign(new Error('Fixture disk full'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  return () => {
    rename.mockRestore();
    syncBuiltinESMExports();
  };
}
