export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
  role: 'admin' | 'engineer' | 'viewer' | string;
  tenantId?: string;
  serviceName?: string;
  serviceKeyId?: string;
}
