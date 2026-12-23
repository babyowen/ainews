'use strict';

// No external DSN, .env, TCP port or shared database. Never point this suite
// at an existing instance, even when a developer has DB_* in their shell.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const mysql = require('mysql2/promise');

async function startMysql(t) {
  const mysqld = process.env.MYSQLD ? path.resolve(process.env.MYSQLD) : 'mysqld';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-mysql-'));
  const dataDir = path.join(root, 'db');
  const socketPath = path.join(root, 'mysql.sock');
  const args = [
    '--no-defaults', '--skip-networking', '--mysqlx=OFF', '--skip-log-bin',
    '--secure-file-priv=NULL', '--datadir=' + dataDir, '--tmpdir=' + root,
    '--socket=' + socketPath, '--pid-file=' + path.join(root, 'mysql.pid'),
    '--innodb-buffer-pool-size=64M',
  ];
  const options = {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
  };
  let server;
  const pools = [];
  const stop = () => {
    if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  };
  t.after(async () => {
    await Promise.allSettled(pools.map(pool => pool.end()));
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'close');
      stop();
      await closed;
    }
    process.off('exit', stop);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The initial root account only exists in this private directory. Only the
  // bootstrap connection uses it, and the app gets a schema-scoped account.
  assert.ok(Buffer.byteLength(socketPath) < 104, 'Set TMPDIR to a shorter path for the MySQL socket');
  execFileSync(mysqld, [...args, '--initialize-insecure'], {
    ...options, timeout: 60000, stdio: 'pipe',
  });
  server = spawn(mysqld, args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
  process.once('exit', stop);
  let diagnostics = '';
  server.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-3000); });
  server.on('error', error => { diagnostics = error.message; });
  let admin;
  for (let i = 0; i < 300 && server.exitCode === null && server.signalCode === null; i++) {
    if (fs.existsSync(socketPath)) {
      try {
        admin = await mysql.createConnection({ socketPath, user: 'root', connectTimeout: 1500 });
        break;
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      }
    }
    await delay(100);
  }
  assert.ok(admin, diagnostics || 'MySQL startup timed out');
  const user = 'edition_test';
  const password = randomBytes(24).toString('hex');
  try {
    const [[info]] = await admin.query(
      'SELECT VERSION() AS version, @@datadir AS dir, @@skip_networking AS isolated, @@socket AS socket'
    );
    assert.equal(fs.realpathSync(info.dir), fs.realpathSync(dataDir));
    assert.equal(info.socket, socketPath);
    assert.equal(Number(info.isolated), 1);
    assert.match(info.version, /^8\./);
    t.diagnostic('MySQL ' + info.version + ', skip_networking=ON, temporary data directory verified');
    await admin.query("CREATE USER 'edition_test'@'localhost' IDENTIFIED BY ?", [password]);
    for (const schema of ['legacy', 'current', 'partial', 'racing', 'backfills']) {
      await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci', [schema]);
      await admin.query("GRANT SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX ON ??.* TO 'edition_test'@'localhost'", [schema]);
    }
    await admin.query("ALTER USER 'root'@'localhost' ACCOUNT LOCK");
  } finally {
    await admin.end();
  }
  function connect(database, dateStrings = false) {
    const pool = mysql.createPool({ socketPath, user, password, database, dateStrings, connectionLimit: 4 });
    pools.push(pool);
    return pool;
  }
  return { root, connect };
}

module.exports = { startMysql };
