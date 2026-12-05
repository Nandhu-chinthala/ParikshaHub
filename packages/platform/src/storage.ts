import { createHash } from 'node:crypto';
import {
  CreateBucketCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface StorageConfig {
  endpoint: string;
  /** Endpoint browsers can reach (differs from `endpoint` inside Docker). Defaults to `endpoint`. */
  publicEndpoint?: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region?: string;
}

/**
 * S3-compatible object storage (MinIO). Buckets are PRIVATE: files are only reachable through our API,
 * which checks authorisation first and then hands out a short-lived presigned URL (or streams the bytes).
 * Key layout: photos/<candidateId>/v<n>.<ext>, admitcards/<applicationId>/v<n>.pdf,
 *             scans/<batchId>/chunk-<i>, sheets/<sheetId>.<ext>
 */
export class ObjectStorage {
  private readonly s3: S3Client;
  private readonly signer: S3Client;
  constructor(private readonly cfg: StorageConfig) {
    const base = { region: cfg.region ?? 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey } };
    this.s3 = new S3Client({ ...base, endpoint: cfg.endpoint });
    this.signer = new S3Client({ ...base, endpoint: cfg.publicEndpoint ?? cfg.endpoint });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
    } catch {
      await this.s3.send(new CreateBucketCommand({ Bucket: this.cfg.bucket }));
    }
  }

  async put(key: string, body: Buffer, contentType: string): Promise<{ checksum: string }> {
    const checksum = createHash('sha256').update(body).digest('hex');
    await this.s3.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType, Metadata: { sha256: checksum } }));
    return { checksum };
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  /** Short-lived signed download URL; call ONLY after authorisation has been checked. */
  presignGet(key: string, ttlSeconds = 120, downloadName?: string): Promise<string> {
    return getSignedUrl(
      this.signer,
      new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, ...(downloadName ? { ResponseContentDisposition: `attachment; filename="${downloadName}"` } : {}) }),
      { expiresIn: ttlSeconds },
    );
  }

  async healthCheck(): Promise<void> {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
  }
}
