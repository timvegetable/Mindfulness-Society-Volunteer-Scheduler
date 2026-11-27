export interface BackupEnvironment {
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  D1_DATABASE_ID?: string;
  R2_BUCKET?: string;
}

export function runBackup(env: BackupEnvironment): Promise<void>;
