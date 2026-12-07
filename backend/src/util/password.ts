import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) {
        reject(error);
      } else {
        resolve(key);
      }
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await deriveKey(password, salt);
  return `scrypt-v1:${salt.toString('hex')}:${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const fields = /^scrypt-v1:([0-9a-f]{32}):([0-9a-f]{128})$/.exec(encoded);
  if (!fields) {
    return false;
  }

  const hash = await deriveKey(password, Buffer.from(fields[1], 'hex'));
  return timingSafeEqual(hash, Buffer.from(fields[2], 'hex'));
}
