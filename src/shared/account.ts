// What a hosted Easel tells a signed-in user's browser about their account.

export interface LinkedService {
  id: string;
  label: string;
  /** where to make a key for it */
  keysPage: string;
  /** the last characters of the linked key, or null if none is linked */
  ending: string | null;
  linkedAt: string | null;
}

export interface AccountInfo {
  email: string;
  services: LinkedService[];
  /** where the user's own tools connect */
  mcpUrl: string;
  /** when the token for them was made, or null if there is none */
  toolsSince: string | null;
}
