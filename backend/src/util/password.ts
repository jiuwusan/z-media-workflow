import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const saltBytes = 16;
const hashBytes = 32;
// 这组 scrypt 参数每次派生约需 32 MiB 内存，增加离线猜解成本。
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

/** 独立保存的密码哈希与随机盐。 */
type PasswordCredentials = {
  passwordHash: string;
  passwordSalt: string;
};

/** 校验新密码的长度及字母、数字要求，符号可选。 */
export function isValidNewPassword(password: unknown): password is string {
  return typeof password === 'string'
    && password.length >= 8
    && password.length <= 128
    && /[A-Za-z]/.test(password)
    && /[0-9]/.test(password);
}

/** 使用指定随机盐异步派生固定长度的 scrypt 哈希。 */
function deriveHash(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, hashBytes, scryptOptions, (error, hash) => {
      if (error) reject(error);
      else resolve(hash);
    });
  });
}

/** 为新密码生成独立随机盐，返回可分别写入数据库的盐与哈希。 */
export async function hashPassword(password: string): Promise<PasswordCredentials> {
  const salt = randomBytes(saltBytes);
  const hash = await deriveHash(password, salt);
  return {
    passwordHash: hash.toString('hex'),
    passwordSalt: salt.toString('hex'),
  };
}

/** 使用已保存的盐重新派生哈希，并以恒定时间比较两份哈希。 */
export async function verifyPassword(
  password: string,
  { passwordHash, passwordSalt }: PasswordCredentials,
): Promise<boolean> {
  // 先拒绝格式错误的历史数据，确保传给 timingSafeEqual 的缓冲区等长。
  if (!/^[a-f0-9]{64}$/.test(passwordHash) || !/^[a-f0-9]{32}$/.test(passwordSalt)) return false;

  const candidate = await deriveHash(password, Buffer.from(passwordSalt, 'hex'));
  return timingSafeEqual(candidate, Buffer.from(passwordHash, 'hex'));
}
