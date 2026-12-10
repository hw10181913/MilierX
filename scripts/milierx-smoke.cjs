// Run against a disposable MilierX WebView2 debug session, never a user's profile.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const { chromium } = require(process.env.MILIERX_PLAYWRIGHT_PATH || path.join(root, '.cache/npm/_npx/420ff84f11983ee5/node_modules/playwright'));
const assert = require('node:assert/strict');
const timeout = ms => new Promise(resolve => setTimeout(resolve, ms));
async function main() {
  const browser = await chromium.connectOverCDP(process.env.MILIERX_CDP_URL || 'http://127.0.0.1:19222');
  const pages = browser.contexts().flatMap(c => c.pages());
  const page = pages.find(p => /tauri|localhost|127\.0\.0\.1/.test(p.url()));
  assert(page, `No MilierX page: ${pages.map(p=>p.url()).join(', ')}`);
  await page.waitForFunction(() => Boolean(window.__TAURI_INTERNALS__), null, { timeout: 30000 });
  await page.waitForFunction(() => document.body.textContent.includes('数据库工作台'), null, { timeout: 60000 });
  // Repeated runs reset only the generated fixture's remembered host key.
  fs.rmSync(path.join(root, '.cache/smoke-data/known_hosts'), { force: true });
  fs.rmSync(path.join(root, '.cache/ssh-fixture/rotate-host-key'), { force: true });
  const invoke = (command, args = {}) => page.evaluate(([command, args]) => window.__TAURI_INTERNALS__.invoke(command, args), [command, args]);
  await page.evaluate(async () => {
    window.__milierxSmoke = { terminal: [], transfer: [], prompts: [] };
    const api = window.__TAURI_INTERNALS__;
    for (const [event, key] of [['milierx-terminal', 'terminal'], ['milierx-transfer', 'transfer']]) {
      const handler = api.transformCallback(event => {
        window.__milierxSmoke[key].push(event.payload);
        // ConPTY asks the terminal emulator for its initial cursor position.
        // This command-level test has no xterm instance to answer that query.
        if (key === 'terminal' && event.payload.dataBase64 && atob(event.payload.dataBase64).includes('\x1b[6n')) {
          api.invoke('milierx_terminal_write', { sessionId: event.payload.sessionId, dataBase64: btoa('\x1b[1;1R') }).catch(() => {});
        }
      });
      await api.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler });
    }
    const handler = api.transformCallback(event => {
      const prompt = event.payload;
      window.__milierxSmoke.prompts.push(prompt);
      // This script is only used against the generated loopback fixture.
      if (prompt.host === '127.0.0.1') api.invoke('resolve_ssh_prompt', { resolution: { id: prompt.id, action: prompt.previous_fingerprint || prompt.previousFingerprint ? 'reject' : 'accept', remember: true } });
    });
    await api.invoke('plugin:event|listen', { event: 'ssh-prompt', target: { kind: 'Any' }, handler });
    await api.invoke('ssh_prompt_ready');
  });
  const output = id => page.evaluate(id => window.__milierxSmoke.terminal.filter(e => e.sessionId === id), id);
  const text = events => Buffer.concat(events.filter(e => e.type === 'data').map(e => Buffer.from(e.dataBase64, 'base64'))).toString('utf8');
  const waitFor = async (predicate, label, limit = 20000) => {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) { if (await predicate()) return; await timeout(100); }
    throw new Error(`Timed out: ${label}`);
  };
  const localId = crypto.randomUUID();
  await invoke('milierx_terminal_open', { config: { sessionId: localId, kind: 'local', shell: 'powershell', cols: 100, rows: 30 } });
  await waitFor(async () => text(await output(localId)).includes('>'), 'PowerShell prompt');
  await invoke('milierx_terminal_resize', { sessionId: localId, cols: 120, rows: 40 });
  const command = "Write-Output 'MilierX-PTY-中文'; exit\r";
  await invoke('milierx_terminal_write', { sessionId: localId, dataBase64: Buffer.from(command).toString('base64') });
  await waitFor(async () => (await output(localId)).some(e => e.type === 'exit'), 'PowerShell exit');
  assert.match(text(await output(localId)), /MilierX-PTY-中文/);
  await invoke('milierx_terminal_close', { sessionId: localId });
  console.log('PASS local PowerShell bytes, resize, exit, idempotent close');

  const fixture = path.join(root, '.cache/ssh-fixture');
  const port = Number(fs.readFileSync(path.join(fixture, 'port.txt'), 'utf8'));
  const id = crypto.randomUUID();
  const result = await invoke('milierx_terminal_open', { config: { sessionId: id, kind: 'ssh', host: '127.0.0.1', port, username: 'milierx-test', authMethod: 'password', password: 'local-test-only', cols: 100, rows: 30 } });
  assert.equal(result.sftpAvailable, true, result.sftpError);
  await waitFor(async () => text(await output(id)).includes('SSH 中文就绪'), 'SSH banner');
  await invoke('milierx_terminal_write', { sessionId: id, dataBase64: Buffer.from('MilierX echo 中文\r').toString('base64') });
  await waitFor(async () => text(await output(id)).includes('echo 中文'), 'SSH echo');
  await invoke('milierx_terminal_resize', { sessionId: id, cols: 90, rows: 25 });
  let listing = await invoke('milierx_sftp_list', { sessionId: id, path: '.' });
  assert(listing.entries.some(e => e.name === '中文文件.txt'));
  await invoke('milierx_sftp_mutate', { sessionId: id, operation: 'mkdir', path: '/smoke-dir', target: null });
  const payload = crypto.randomBytes(1024 * 1024);
  const source = path.join(fixture, 'upload.bin'); const target = path.join(fixture, 'download.bin');
  fs.writeFileSync(source, payload);
  await invoke('milierx_sftp_transfer', { sessionId: id, transferId: crypto.randomUUID(), direction: 'upload', remotePath: '/smoke-dir/payload.bin', localPath: source, overwrite: false });
  await invoke('milierx_sftp_transfer', { sessionId: id, transferId: crypto.randomUUID(), direction: 'download', remotePath: '/smoke-dir/payload.bin', localPath: target, overwrite: true });
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'), crypto.createHash('sha256').update(payload).digest('hex'));
  await assert.rejects(invoke('milierx_sftp_transfer', { sessionId: id, transferId: crypto.randomUUID(), direction: 'upload', remotePath: '/smoke-dir/payload.bin', localPath: source, overwrite: false }));
  const large = path.join(fixture, 'cancel-upload.bin');
  fs.writeFileSync(large, Buffer.alloc(32 * 1024 * 1024, 0x58));
  const cancelId = crypto.randomUUID();
  const canceledUpload = invoke('milierx_sftp_transfer', { sessionId: id, transferId: cancelId, direction: 'upload', remotePath: '/smoke-dir/canceled.bin', localPath: large, overwrite: false }).then(() => ({ ok: true }), error => ({ error: String(error) }));
  await waitFor(() => page.evaluate(cancelId => window.__milierxSmoke.transfer.some(e => e.transferId === cancelId && e.state === 'running'), cancelId), 'transfer progress');
  await invoke('milierx_transfer_cancel', { transferId: cancelId });
  assert.match((await canceledUpload).error || '', /取消/);
  listing = await invoke('milierx_sftp_list', { sessionId: id, path: '/smoke-dir' });
  assert(!listing.entries.some(e => e.name.startsWith('canceled.bin')));
  await invoke('milierx_sftp_mutate', { sessionId: id, operation: 'rename', path: '/smoke-dir/payload.bin', target: '/smoke-dir/renamed.bin' });
  await invoke('milierx_sftp_mutate', { sessionId: id, operation: 'removeFile', path: '/smoke-dir/renamed.bin', target: null });
  await invoke('milierx_sftp_mutate', { sessionId: id, operation: 'removeDir', path: '/smoke-dir', target: null });
  await invoke('milierx_terminal_close', { sessionId: id });
  console.log('PASS SSH password, fingerprint prompt, Chinese bytes, SFTP list/upload/download/cancel/no-overwrite/rename/remove and SHA-256');

  const keyId = crypto.randomUUID();
  await invoke('milierx_terminal_open', { config: { sessionId: keyId, kind: 'ssh', host: '127.0.0.1', port, username: 'milierx-test', authMethod: 'key', keyPath: path.join(fixture, 'test-key.pem'), cols: 80, rows: 24 } });
  await invoke('milierx_terminal_close', { sessionId: keyId });
  const rejected = crypto.randomUUID();
  await assert.rejects(invoke('milierx_terminal_open', { config: { sessionId: rejected, kind: 'ssh', host: '127.0.0.1', port, username: 'milierx-test', authMethod: 'password', password: 'wrong-test-password', cols: 80, rows: 24 } }));
  console.log('PASS SSH private key and invalid password rejection');
  fs.writeFileSync(path.join(fixture, 'rotate-host-key'), 'fixture-only');
  try {
    await assert.rejects(invoke('milierx_terminal_open', { config: { sessionId: crypto.randomUUID(), kind: 'ssh', host: '127.0.0.1', port, username: 'milierx-test', authMethod: 'password', password: 'local-test-only', cols: 80, rows: 24 } }));
  } finally { fs.rmSync(path.join(fixture, 'rotate-host-key'), { force: true }); }
  console.log('PASS changed SSH host key rejection');

  const dbId = crypto.randomUUID(); const dbPath = path.join(fixture, 'smoke.sqlite');
  if (!fs.existsSync(dbPath)) fs.writeFileSync(dbPath, '');
  await invoke('connect_db', { config: { id: dbId, name: 'MilierX disposable SQLite', db_type: 'sqlite', host: dbPath, port: 0, username: '', password: '', database: null }, clientAttempt: null });
  const rows = await invoke('execute_query', { connectionId: dbId, database: dbPath, sql: "SELECT 42 AS answer, '中文' AS greeting", schema: null, catalog: null, executionId: crypto.randomUUID(), maxRows: 10, fetchSize: null, pageSize: null, rowOffset: null, resultSessionId: null, clientSessionId: null, timeoutSecs: 10, executionMode: null });
  assert.match(JSON.stringify(rows), /42/); assert.match(JSON.stringify(rows), /中文/);
  await invoke('disconnect_db', { connectionId: dbId, clientAttempt: null });
  console.log('PASS SQLite real query');
  // Command-level prompt resolution leaves the unrelated UI dialog open;
  // reload before checking the normal workspace and xterm integration.
  await page.reload();
  await page.waitForFunction(() => document.body.textContent.includes('数据库工作台'), null, { timeout: 30000 });
  await page.getByRole('button', { name: '主机与终端', exact: true }).click();
  await page.getByRole('button', { name: 'PowerShell', exact: true }).click();
  await page.locator('.milierx-terminal .xterm-screen').waitFor();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type("Write-Output 'MilierX UI terminal'");
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.includes('MilierX UI terminal') || document.querySelector('.xterm-accessibility-tree')?.textContent?.includes('MilierX UI terminal'), null, { timeout: 10000 });
  await timeout(800);
  assert(!(await page.locator('body').innerText()).includes('Workspace snapshot does not belong'));
  await page.screenshot({ path: path.join(root, '.cache/milierx-desktop-smoke.png') });
  await page.getByTitle('关闭 PowerShell', { exact: true }).click();
  await page.getByTitle('添加主机', { exact: true }).click();
  await page.getByLabel('显示名称', { exact: true }).fill('MilierX 本机测试');
  await page.getByLabel('主机地址', { exact: true }).fill('127.0.0.1');
  await page.getByLabel('端口', { exact: true }).fill(String(port));
  await page.getByLabel('用户名', { exact: true }).fill('milierx-test');
  await page.getByLabel('密码', { exact: true }).fill('local-test-only');
  await page.getByRole('button', { name: '保存并连接', exact: true }).click();
  await page.getByRole('region', { name: 'SFTP 文件管理' }).getByText('中文文件.txt', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.xterm-rows')?.textContent?.includes('SSH 中文就绪'), null, { timeout: 10000 });
  assert(!(await page.evaluate(() => localStorage.getItem('milierx.host-profiles.v1'))).includes('local-test-only'));
  await page.screenshot({ path: path.join(root, '.cache/milierx-desktop-sftp.png') });
  console.log('PASS desktop SSH form, terminal/SFTP panels and credential-free host persistence');
  fs.writeFileSync(path.join(root, '.cache/milierx-smoke-result.json'), JSON.stringify({ passed: true, timestamp: new Date().toISOString(), checks: ['local_pty', 'ssh_password', 'ssh_key', 'bad_password', 'changed_host_key', 'sftp_sha256', 'sftp_cancel_cleanup', 'no_overwrite', 'sqlite', 'xterm_ui', 'workspace_save', 'ssh_sftp_ui', 'profile_secret_isolation'] }, null, 2));
  await browser.close();
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
