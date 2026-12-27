import { requireThat as check } from './expression.js';

// Inject an AWS SDK v3 client configured for the installation's MinIO endpoint.
export function s3ReleaseStore(client, bucket, { GetObjectCommand, PutObjectCommand }) {
  return {
    async read(path) {
      let result;
      try {
        result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: path }));
      } catch (error) {
        if (error.name === 'NoSuchKey') {
          return null;
        }
        throw error;
      }
      if (!Number.isSafeInteger(result.ContentLength) || result.ContentLength < 0 ||
          result.ContentLength > 1024 * 1024) {
        result.Body.destroy();
        throw Error('Invalid release length');
      }
      return { body: await result.Body.transformToString('utf-8'), etag: result.ETag };
    },
    async write(path, body, expected) {
      check(expected === null || (typeof expected === 'string' && expected && expected !== '*'),
        'Missing conditional token');
      const condition = expected === null ? { IfNoneMatch: '*' } : { IfMatch: expected };
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: path, Body: body, ContentType: 'application/json', ...condition,
      }));
    },
  };
}
