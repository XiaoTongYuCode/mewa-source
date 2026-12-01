import OSS from 'ali-oss';
import CredentialModule, { Config } from '@alicloud/credentials';
import { createHash } from 'node:crypto';
import type { ObjectStorageClient } from './file-store.js';

export interface ManagedObjectStorage {
  client: Pick<ObjectStorageClient, 'put' | 'get' | 'delete'>;
  /** Stable bucket identity; never contains credentials or a signed URL. */
  storeId: string;
  prefix: string;
}
export const fileDigest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export function verifyObjectBytes(data: unknown, bytes: number, sha256: string): Buffer {
  if (!Buffer.isBuffer(data) || data.length !== bytes || fileDigest(data) !== sha256) throw new Error('Object content integrity check failed');
  return data;
}

/** Explicit credentials only: never picks up an unrelated developer CLI account. */
export async function configuredManagedObjectStorage(env: NodeJS.ProcessEnv = process.env): Promise<ManagedObjectStorage | undefined> {
  const backend = env.MEWA_FILE_STORE_BACKEND?.trim() || 'postgres';
  if (backend === 'postgres') return undefined;
  if (backend !== 'oss') throw new Error('Canonical file storage must be postgres or oss');
  const required = (key: string) => { const value = env[key]?.trim(); if (!value) throw new Error(`${key} is required for OSS storage`); return value; };
  const region = required('MEWA_OSS_REGION'), bucket = required('MEWA_OSS_BUCKET');
  if (!/^oss-[a-z0-9-]+$/.test(region) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Invalid OSS region or bucket');
  const prefix = env.MEWA_OSS_PREFIX?.trim() || 'mewa/production';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/.test(prefix) || prefix.includes('//') || prefix.endsWith('/')) throw new Error('Invalid OSS object prefix');
  const endpoint = env.MEWA_OSS_ENDPOINT?.trim();
  if (endpoint) {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/' || ![`${region}.aliyuncs.com`, `${region}-internal.aliyuncs.com`].includes(url.hostname)) throw new Error('OSS endpoint must be the HTTPS regional Alibaba endpoint');
  }
  let credentials: { accessKeyId: string; accessKeySecret: string; stsToken?: string };
  let refreshSTSToken: (() => Promise<{ accessKeyId: string; accessKeySecret: string; stsToken: string }>) | undefined;
  if (env.MEWA_OSS_RAM_ROLE?.trim()) {
    if (env.MEWA_OSS_ACCESS_KEY_ID || env.MEWA_OSS_ACCESS_KEY_SECRET || env.MEWA_OSS_STS_TOKEN) throw new Error('Choose ECS role or explicit OSS credentials, not both');
    // The package is CommonJS; its default export is a module in native ESM.
    const Credential = (CredentialModule as unknown as { default?: typeof CredentialModule }).default ?? CredentialModule;
    const provider = new Credential(new Config({ type: 'ecs_ram_role', roleName: env.MEWA_OSS_RAM_ROLE.trim(), disableIMDSv1: true }));
    refreshSTSToken = async () => {
      const value = await provider.getCredential();
      if (!value.accessKeyId || !value.accessKeySecret || !value.securityToken) throw new Error('ECS role did not supply OSS credentials');
      return { accessKeyId: value.accessKeyId, accessKeySecret: value.accessKeySecret, stsToken: value.securityToken };
    };
    credentials = await refreshSTSToken();
  } else credentials = { accessKeyId: required('MEWA_OSS_ACCESS_KEY_ID'), accessKeySecret: required('MEWA_OSS_ACCESS_KEY_SECRET'), ...(env.MEWA_OSS_STS_TOKEN ? { stsToken: env.MEWA_OSS_STS_TOKEN } : {}) };
  const client = new OSS({ region, bucket, ...credentials, endpoint, secure: true, authorizationV4: true, timeout: 15_000,
    ...(refreshSTSToken ? { refreshSTSToken, refreshSTSTokenInterval: 0 } : {}) });
  return { client, storeId: `oss://${region}/${bucket}`, prefix };
}
