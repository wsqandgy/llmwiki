/** Prefix of every public endpoint. */
export const API_PREFIX = '/api/v1';

/** `GET /api/v1/meta`: lets the CLI detect an incompatible server before doing any work. */
export interface MetaResponse {
  serverVersion: string;
  /** Oldest CLI version this server still accepts. The Skill ships inside the CLI, so this bounds it too. */
  minCliVersion: string;
  /** Optional capabilities, so clients can feature-detect instead of comparing versions. */
  capabilities: string[];
}

/** Prefix of every admin endpoint. Served only on the Unix socket inside the data directory. */
export const ADMIN_PREFIX = '/admin';

/** `GET /healthz` and `GET /readyz`. Deliberately says nothing else about the server. */
export interface HealthResponse {
  status: 'ok';
}
