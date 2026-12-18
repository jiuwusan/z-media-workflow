const assert = require('node:assert/strict');
const test = require('node:test');

const password = 'MediaWorkflow-测试-密码';

test('a new password needs at least eight characters, a letter, and a digit', () => {
  const { isValidNewPassword } = require('../src/util/password');
  const accepted = ['Abcd1234', 'abcd12!@', 'a1' + 'x'.repeat(126)];
  const rejected = ['Abcd123', 'abcdefgh', '12345678', 'a1' + 'x'.repeat(127), undefined];

  for (const candidate of accepted) assert.equal(isValidNewPassword(candidate), true);
  for (const candidate of rejected) assert.equal(isValidNewPassword(candidate), false);
});

test('each account gets an independent salt and hash for the same password', async () => {
  const { hashPassword } = require('../src/util/password');
  const [first, second] = await Promise.all([hashPassword(password), hashPassword(password)]);

  assert.notEqual(first.passwordSalt, second.passwordSalt);
  assert.notEqual(first.passwordHash, second.passwordHash);
  assert.notEqual(first.passwordHash, password);
});

test('password verification uses the stored salt and rejects incorrect input', async () => {
  const { hashPassword, verifyPassword } = require('../src/util/password');
  const credentials = await hashPassword(password);
  const anotherAccount = await hashPassword(password);

  assert.equal(await verifyPassword(password, credentials), true);
  assert.equal(await verifyPassword('incorrect-password', credentials), false);
  assert.equal(await verifyPassword(password, {
    ...credentials,
    passwordSalt: anotherAccount.passwordSalt,
  }), false);
  assert.equal(await verifyPassword(password, {
    ...credentials,
    passwordHash: credentials.passwordHash.slice(2),
  }), false);
});
