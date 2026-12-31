import { decrypt } from './encryption';

interface StoredSetting {
  key?: unknown;
  value?: unknown;
  encrypted?: unknown;
}

/** One stored setting, ready to use. `value` is null when nothing is usable. */
export interface ReadSetting {
  value: string | null;
  /** A value is saved but cannot be decrypted, so it has to be saved again. */
  unreadable: boolean;
}

/**
 * Read a raw settings row. An encrypted value that cannot be decrypted
 * (ENCRYPTION_KEY is not the one it was saved with, or the row came from
 * another org) comes back as null, never as its ciphertext: callers send these
 * values to outside services as credentials.
 *
 * A saved blank decrypts to '' and is not unreadable, so test `unreadable`,
 * not the truthiness of `value`.
 */
export function readSettingValue(orgId: string, row: StoredSetting): ReadSetting {
  if (row.value === null || row.value === undefined || row.value === '') return { value: null, unreadable: false };
  if (!row.encrypted) return { value: row.value as string, unreadable: false };
  const key = String(row.key);
  const value = decrypt(row.value, `${orgId}:${key}`, `setting ${key}`);
  return { value, unreadable: value === null };
}

/** What to tell a person about a setting that `readSettingValue` flagged. */
export function unreadableSettingMessage(key: string): string {
  return `The saved ${key} can't be read with this server's encryption key. Save it again on the Integrations page.`;
}
