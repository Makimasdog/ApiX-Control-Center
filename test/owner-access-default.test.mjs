import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createOwnerAccess} from '../src/infrastructure/owner-access.mjs';

// 本文件不能引入 test/local-fetch.mjs：它会开启令牌校验，而这里要验证默认免验证。
async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'apix-owner-default-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

test('默认信任本机访问，浏览器不再需要输入验证码', async () => {
  const saved = process.env.APIX_OWNER_TOKEN_REQUIRED;
  delete process.env.APIX_OWNER_TOKEN_REQUIRED;
  try {
    await withDirectory(async directory => {
      const access = createOwnerAccess(4173, directory);
      assert.equal(access.required, false);
      assert.equal(access.authorized({headers: {}}), true);
      assert.equal(access.authorized({headers: {authorization: 'Bearer wrong'}}), true);
    });
  } finally {
    if (saved !== undefined) process.env.APIX_OWNER_TOKEN_REQUIRED = saved;
  }
});

test('设置 APIX_OWNER_TOKEN_REQUIRED=1 时恢复令牌校验', async () => {
  const saved = process.env.APIX_OWNER_TOKEN_REQUIRED;
  process.env.APIX_OWNER_TOKEN_REQUIRED = '1';
  try {
    await withDirectory(async directory => {
      const access = createOwnerAccess(4173, directory);
      assert.equal(access.required, true);
      assert.equal(access.authorized({headers: {}}), false);
      assert.equal(access.authorized({headers: {authorization: 'Bearer wrong'}}), false);
      const token = access.cookie().split(';')[0].split('=')[1];
      assert.equal(access.authorized({headers: {authorization: `Bearer ${token}`}}), true);
      assert.equal(access.authorized({headers: {cookie: `apix_owner_4173=${token}`}}), true);
    });
  } finally {
    if (saved === undefined) delete process.env.APIX_OWNER_TOKEN_REQUIRED;
    else process.env.APIX_OWNER_TOKEN_REQUIRED = saved;
  }
});
