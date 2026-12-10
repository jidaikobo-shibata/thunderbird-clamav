// Dependency-free UI smoke test using a separate headless Chrome profile/CDP.
// It serves only extension assets and uses synthetic mail, never a real profile.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const catalogs = Object.fromEntries(await Promise.all(["ja", "en"].map(async language =>
  [language, JSON.parse(await readFile(path.join(root, "thunderbird/_locales", language, "messages.json"), "utf8"))])));
const profile = await mkdtemp(path.join(tmpdir(), "clam-mail-ui-"));
const output = path.join(root, ".codex-private", "test-output", "ui");
await mkdir(output, { recursive: true });
const installer = process.argv.includes("--direct") ? null : execFileSync("python3", ["-c",
  "from pathlib import Path; from scripts.build_mail_check import installer_bytes; import sys; sys.stdout.buffer.write(installer_bytes(Path.cwd()))"], {cwd:root});
const server = createServer(async (request, response) => {
  const name = new URL(request.url, "http://localhost").pathname.slice(1);
  if (!["scanner-health.mjs", "find-attention.mjs", "automatic-idle.mjs", "options.html", "options.mjs", "feedback.mjs", "state-storage.mjs", "scan-history.mjs", "direct-transport.mjs", "direct-view.mjs", "dashboard.html", "dashboard.css", "dashboard.js", "review.mjs", "scan-policy.mjs", "quarantine.mjs", "quarantine-ui.mjs", "core.mjs", "results.mjs", "folder-scan.mjs", "folder-labels.mjs", "installation.mjs", "i18n.mjs", "installer.pyz", "icon.svg"].includes(name)) {
    response.writeHead(404).end(); return;
  }
  const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml", ".pyz": "application/octet-stream" };
  response.setHeader("Content-Type", types[path.extname(name)]);
  if (name === "installer.pyz") {
    if (!installer) { response.writeHead(404).end(); return; }
    response.end(installer);
  } else response.end(await readFile(path.join(root, "thunderbird", name)));
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const chromeCommand = process.platform === "darwin"
  ? "/Applications/Chromium.app/Contents/MacOS/Chromium" : "/opt/google/chrome/chrome";
const chrome = spawn(chromeCommand, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-component-update", "--remote-debugging-pipe",
  "--user-data-dir=" + profile, "about:blank"
], {
  stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=" + path.join(profile, "no-session-bus") }
});
let sequence = 0, buffer = "", errors = "";
const pending = new Map();
chrome.stderr.on("data", data => { errors = (errors + data).slice(-4000); });
chrome.stdio[4].on("data", data => {
  buffer += data.toString();
  let end;
  while ((end = buffer.indexOf("\0")) !== -1) {
    const value = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
    const waiter = pending.get(value.id);
    if (!waiter) continue;
    pending.delete(value.id); clearTimeout(waiter.timer);
    value.error ? waiter.reject(new Error(JSON.stringify(value.error))) : waiter.resolve(value.result);
  }
});
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out: " + errors)); }, 60000);
    pending.set(id, { resolve, reject, timer });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

try {
  await cdp("Browser.getVersion");
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const call = (method, params) => cdp(method, params, sessionId);
  const evaluate = async expression => {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await call("Page.enable");
  await call("Page.addScriptToEvaluateOnNewDocument", { source: `
    const catalogs = ${JSON.stringify(catalogs)};
    const direct = ${JSON.stringify(process.argv.includes("--direct"))};
    const language = sessionStorage.getItem("fixture-language") || "ja";
    const messages = catalogs[language === "ja" ? "ja" : "en"];
    const getMessage = (key, values = []) => {
      const entry = messages[key];
      if (!entry) throw new Error("Missing translation: " + key);
      return entry.message.replace(/\\$([A-Z0-9_]+)\\$/gi, (match, name) => {
        const content = entry.placeholders?.[name.toLowerCase()]?.content;
        return content?.startsWith("$") ? String(values[Number(content.slice(1)) - 1]) : content || match;
      });
    };
    window.testCalls = [];
    window.confirmResult = true;
    window.permissionGranted = true;
    window.failSettings = false; window.failPrepareDelete = false; window.failRefresh = false; window.failRetry = false;
    window.holdDeletePreparation = false; window.releaseDeletePreparation = false; window.ignorePreparationCancel = false;
    window.cancelUninstall = true;
    window.failSave = false;
    window.customSaveName = null;
    const downloadItems = new Map(), downloadListeners = new Set();
    window.confirm = () => confirmResult;
    const makeRecord = (key, status, accountId = "test") => ({ key, status, sha256: "test",
      updatedAt: new Date(Date.UTC(2026, 10, 14, 9) - Number(key.replace(/[^0-9]/g, '') || 0) * 1000).toISOString(),
      engine: "ClamAV test", signatures: status === "detected" ? ["Eicar-Test-Signature"] : [],
      detail: status === "detected" ? "脅威候補を検出しました。" : "検査結果",
      locator: { accountId, author: key === "r0" ? '<img src=x onerror="window.bad=true">' : "送信者",
        subject: key === "r0" ? "テスト添付メール" : "メール " + key, folder: { path: "/Inbox" } } });
    window.testState = { directMigrationBackup: direct ? {path:"/synthetic/profile/clam-mail-check-backup.json"} : null, ok: true, issue: "", batch: null, folderJob: null, folderRequest: null,
      installation: { state: direct ? "integrated" : sessionStorage.getItem("fixture-installation") || "managed", version: "0.19.2", healthy: true, detail: "導入済み" },
      settings: { enabled: false, accountIds: [], notifications: true },
      accounts: [{ id: "test", name: "テストアカウント", type: "imap" }, { id: "other", name: "別アカウント", type: "imap" }],
      records: [makeRecord("r0", "detected"), makeRecord("r1", "detected", "other"),
        makeRecord("r2", "clean"), makeRecord("r3", "incomplete", "other"),
        makeRecord("r4", "queued"), makeRecord("r5", "deleted"),
        ...Array.from({ length: 55 }, (_, i) => makeRecord("r" + (i + 6), "clean"))] };
    testState.records[2].candidateOrigin = {locator:{accountId:"test",folder:{accountId:"test",path:"/Receipt"}},differences:["folder","id"]};
    if (sessionStorage.getItem('fixture-open-attention')) {
      testState.resultsRequest = 'initial-toolbar-attention'; testState.resultsFilter = 'attention';
    }
    function fixtureHealth() {
      const code = testState.installation.state === "unavailable" ? "helper_unavailable" : sessionStorage.getItem("fixture-health");
      if (code) return { status: "error", code, checkedAt: new Date().toISOString(), detail: getMessage(code === "clamav_missing" ? "clamavMissing" : code === "clamav_unusable" ? "clamavUnusable" : "helperClamavUnknown") };
      return { status: "ready", engine: "ClamAV test", detail: "接続可能", checkedAt: new Date().toISOString() };
    }
    const target = key => { const record = testState.records.find(record => record.key === key);
      return { key, author: record.locator.author, subject: record.locator.subject,
        folder: "/Inbox", accountId: record.locator.accountId, status: record.status, signatures: record.signatures }; };
    let batchKeys = [], forgetKeys = [];
    window.messenger = { i18n: { getUILanguage: () => language, getMessage }, runtime: { getPlatformInfo: async () => ({os:${JSON.stringify(process.argv.includes("--mac") ? "mac" : "linux")},arch:${JSON.stringify(process.argv.includes("--intel") ? "x86-64" : "aarch64")}}), getManifest: () => ({ version: direct ? "0.20.0a2" : "0.19.2", ...(direct ? {experiment_apis:{clamDirect:{}}} : {}) }), getURL: name => "/" + name, sendMessage: async request => {
      testCalls.push(request);
      if (request.type === "state" && failRefresh) return {ok:false,error:"synthetic refresh failure"};
      if (request.type === "retry" && failRetry) return {ok:false,error:"synthetic retry failure"};
      if (request.type === "state" && testState.startupFailure) return {ok:false,startupFailed:true,error:"synthetic startup storage failure"};
      if (request.type === "state") return structuredClone(testState);
      if (request.type === "clearOverflow") testState.overflowReport = null;
      if (request.type === "helperInfo") {
        testState.lastHealth = fixtureHealth();
        testState.installation.clamavCode = testState.lastHealth.code || "ready";
        return { ok: true, installation: testState.installation, health: testState.lastHealth };
      }
      if (request.type === "helperPlan") { testState.maintenance = true; testState.maintenanceOperation = request.operation; return { ok: true,
        plan: { token: "maintenance-token", operation: request.operation, version: "0.19.2", paths: ["/synthetic/home/.local/lib/clam-mail-check"] } }; }
      if (request.type === "helperCancel") testState.maintenance = false;
      if (request.type === "helperApply") { testState.maintenance = false;
        testState.helperRemoved = testState.maintenanceOperation === "uninstall";
        testState.installation = { state: testState.helperRemoved ? "removed" : "managed", version: "0.19.2", healthy: true,
          detail: testState.helperRemoved ? "補助プログラムを削除しました。" : "補助プログラムを更新しました。", retained: [] };
        return { ok: true, installation: testState.installation }; }
      if (request.type === "helperMarkRemoved") { testState.helperRemoved = true; testState.installation = { state: "removed" }; }

      if (request.type === "settings") {
        if (failSettings) return { ok: false, error: "synthetic storage failure" };
        if (request.expectedSettings !== undefined && request.expectedSettings !== JSON.stringify(testState.settings))
          return { ok:false, error:getMessage("settingsConflict") };
        testState.settings = structuredClone(request.settings);
        for (const record of testState.records) {
          if (record.status === "queued" && record.source === "automatic" && (!request.settings.enabled || !request.settings.accountIds.includes(record.locator.accountId))) {
            record.status = "incomplete"; record.unscannedReason = "automaticExcluded"; record.detail = getMessage("automaticExcludedDetail");
          }
        }
        return { ok: true, settings: structuredClone(testState.settings) };
      }
      const fixtureFolders = [
        { id: "inbox", accountId: "test", path: "/Inbox", name: "受信トレイ" },
        { id: "spam", accountId: "test", path: "/Inbox/Spam", name: "迷惑メール", displayNames: ["受信トレイ", "迷惑メール"] },
        { id: "other-inbox", accountId: "other", path: "/Inbox", name: "受信トレイ" }
      ];
      if (request.type === "reviewMany") {
        const { reviewReason } = await import('/review.mjs');
        for (const key of request.keys) {
          const record = testState.records.find(record => record.key === key);
          if (request.reviewed) record.review = { at: new Date().toISOString(), note: request.note, reason: reviewReason(record), resultHash: record.sha256 || null, fingerprint: 'sha256:' + record.sha256 };
          else delete record.review;
        }
        return { ok: true, count: request.keys.length };
      }
      if (request.type === "quarantineMany") {
        for (const key of request.keys) {
          const record = testState.records.find(record => record.key === key), config = testState.settings.quarantine[record.locator.accountId];
          const folder = fixtureFolders.find(folder => folder.id === config.folderId);
          record.locator.folder = folder; record.quarantine = { status: "moved", destination: folder };
        }
        return { ok: true, moved: request.keys.length, failed: 0 };
      }
      if (request.type === "folderChoices") return { ok: true, folders: window.fixtureFolderOverride ?? fixtureFolders };
      if (request.type === "folderContext") {
        const folders = (request.folderIds || ["inbox"]).map(id => fixtureFolders.find(folder => folder.id === id));
        testState.folderRequest = { token: "folder-token", folder: folders[0], folders };
        return { ok: true, ...testState.folderRequest };
      }
      if (request.type === "folderCancel") testState.folderRequest = null;
      if (request.type === "folderStart") {
        const folders = testState.folderRequest.folders;
        testState.folderRequest = null;
        testState.folderJob = { folders, id: "folder-job", status: "collecting", folder: { accountId: "test", path: "/Inbox" },
          includeSubfolders: request.includeSubfolders, total: null, discovered: 10, completed: 0, scanning: 0,
          counts: { clean: 0, detected: 0, incomplete: 0, error: 0 }, detail: "対象メールを確認しています。",
          startedAt: new Date().toISOString(), finishedAt: null, ignored: 0, skippedFolders: 0 };
        return { ok: true, job: testState.folderJob };
      }
      if (request.type === "folderResume") {
        testState.folderJob.status = "collecting"; testState.folderJob.total = null;
        testState.folderJob.finishedAt = null; testState.folderJob.detail = "処理済みメールと照合中";
      }
      if (request.type === "folderDelete") testState.folderJob = null;
      if (request.type === "folderStop") { testState.folderJob.status = "stopped"; testState.folderJob.scanning = 0;
        testState.folderJob.finishedAt = new Date().toISOString(); testState.folderJob.detail = "中止しました。"; }

      if (request.type === "acknowledgeReceiptRecovery") {
        if (request.token !== testState.receiptRecovery?.token) return {ok:false,error:"stale receipt notice"};
        testState.receiptRecovery = null;
        return {ok:true};
      }
      if (request.type === "health") {
        delete testState.startupFailure;
        testState.lastHealth = fixtureHealth();
        testState.installation.clamavCode = testState.lastHealth.code || "ready";
        return { ok: true, health: testState.lastHealth };
      }
      if (request.type === "clear") testState.records = testState.records.filter(record => ["queued", "scanning"].includes(record.status));
      if (request.type === "prepareForget") { forgetKeys = request.keys; return { ok: true, token: "history", targets: forgetKeys.map(target) }; }
      if (request.type === "forgetMany") {
        testState.records = testState.records.filter(record => !forgetKeys.includes(record.key));
        return { ok: true, keys: forgetKeys, count: forgetKeys.length, skipped: 0 };
      }
      if (request.type === "cancelBatch" && testState.batch?.id === request.id) {
        testState.batch.stopRequested = true; testState.batch.active = false;
        testState.batch.cancelled = testState.batch.total - testState.batch.completed;
      }
      if (request.type === "prepareDelete") return { ok: true, token: "test-ticket", ...target(request.key) };
      if (request.type === "deletePermanently") testState.records.find(record => record.key === request.key).status = "deleted";
      if (request.type === "cancelDeletePreparation" && testState.batch?.preparationId === request.preparationId && !ignorePreparationCancel) testState.batch.stopRequested = true;
      if (request.type === "scanHistoryCandidate" && request.bulk) {
        (window.bulkLinks ||= {})[request.key] = "r2";
        return {ok:true,candidateKey:"r2"};
      }
      if (request.type === "locateHistory" && request.bulk && window.bulkLinks?.[request.key])
        return {ok:true,candidateKey:"r2",folder:{path:"/Archive"}};
      if (request.type === "locateHistory" && request.bulk && request.key === "r0") return {ok:true, candidates:[]};
      if (request.type === "locateHistory") return {ok:true, candidates:[{id:21, position:"candidate",folder:{accountId:"test",path:"/Archive",name:"Archive"}}]};
      if (request.type === "prepareDeleteBatch") {
        if (window.lookupFailure && request.keys.includes(window.lookupFailure)) return {ok:true, failures:[{key:window.lookupFailure,detail:"Moved"}]};
        if (failPrepareDelete) return {ok:false,error:"synthetic content mismatch <img src=x onerror=window.bad=true>" + " 検査対象の確認に失敗しました。".repeat(25)};
        batchKeys = request.keys;
        if (holdDeletePreparation) {
          testState.batch={id:'held-preparation',preparationId:request.preparationId,operation:'delete',phase:'prepare',active:true,completed:0,total:batchKeys.length};
          while(!releaseDeletePreparation&&!testState.batch.stopRequested) await new Promise(resolve=>setTimeout(resolve,20));
          testState.batch.active=false;
          if(testState.batch.stopRequested)return{ok:true,cancelled:true,targets:[]};
        }
        return { ok: true, token: "batch", targets: batchKeys.map(target) };
      }
      if (request.type === "deleteBatch") return { ok: true, results: batchKeys.map((key, i) => {
        if (i === 0) testState.records.find(record => record.key === key).status = "deleted";
        return { key, deleted: i === 0, error: i === 0 ? undefined : "模擬の削除失敗" }; }) };
      if (request.type === "retryMany") return { ok: true, count: request.keys.length };
      return { ok: true };
    } }, management: { uninstallSelf: async options => {
      testCalls.push({ type: "uninstallSelf", ...options });
      if (cancelUninstall) throw new Error("synthetic cancel");
    } }, downloads: {
      onChanged: { addListener: listener => downloadListeners.add(listener), removeListener: listener => downloadListeners.delete(listener) },
      search: async query => downloadItems.has(query.id) ? [downloadItems.get(query.id)] : [],
      cancel: async id => { downloadItems.get(id).state = "interrupted"; },
      download: async options => {
        testCalls.push({ type: "saveDownload", ...options });
        if (failSave) throw new Error("synthetic save dialog canceled");
        const name = customSaveName || options.filename;
        const anchor = document.createElement("a"); anchor.href = options.url; anchor.download = name;
        document.body.append(anchor); anchor.click(); anchor.remove();
        const id = downloadItems.size + 1;
        downloadItems.set(id, { id, state: "complete", filename: "/synthetic/downloads/" + name });
        return id;
      }
    }, permissions: { contains: async () => permissionGranted, request: async value => { testCalls.push({ type: "permission", ...value }); return permissionGranted; } } };
  ` });
  const until = (expression, timeout = 5000) => evaluate(`new Promise((resolve, reject) => {
    const timer = setInterval(() => { if (${expression}) { clearInterval(timer); clearTimeout(deadline); resolve(true); } }, 20);
    const deadline = setTimeout(() => { clearInterval(timer); reject(new Error('UI condition timed out')); }, ${timeout});
  })`);
  const dismissMessage = async () => {
    await until("document.getElementById('message-dialog').open");
    await evaluate("document.getElementById('message-close').click()");
    await until("!document.getElementById('message-dialog').open");
  };
  const change = async (id, value, event = "change") => evaluate(`document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)};
    document.getElementById(${JSON.stringify(id)}).dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));`);
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  await call("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/dashboard.html` });
  if (process.argv.includes("--direct")) {
    for (const language of ["ja", "en"]) {
      if (language === "en") {
        await evaluate("sessionStorage.setItem('fixture-language','en-US')");
        await call("Page.reload");
      }
      await until("document.querySelectorAll('#results tr').length === 50 && document.getElementById('panel-settings').contains(document.getElementById('connection-title'))");
      assert.equal(await evaluate("document.querySelectorAll('#results tr')[2].querySelector('.state').textContent"),language === "ja" ? "移動先：未検出" : "At destination: "+catalogs.en.mail086.message);
      assert.ok(await evaluate("document.querySelectorAll('#results tr')[2].querySelector('details .originProof').textContent.includes('/Receipt')"));
      await until("document.getElementById('scan-account').options.length===3 && !document.getElementById('scan-account').disabled");
      assert.equal(await evaluate("document.getElementById('folder-picker').hidden && document.getElementById('scan-folder').hidden"),true);
      await change("scan-account","test");
      assert.equal(await evaluate("!document.getElementById('folder-picker').hidden && !document.getElementById('scan-folder').hidden && document.getElementById('scan-folder').disabled"),true);
      assert.equal(await evaluate("document.getElementById('scan-account').getBoundingClientRect().top < document.querySelector('label[for=scan-account]').getBoundingClientRect().bottom"),true);
      assert.ok(await evaluate("document.querySelector('#folder-options label').getBoundingClientRect().height <= 34"));
      assert.equal(await evaluate("document.getElementById('folder-selection-count').parentElement === document.getElementById('folder-select-visible').parentElement"),true);
      await change("scan-account","");
      assert.equal(await evaluate("document.getElementById('folder-picker').hidden"),true);
      await evaluate("testState.folderJob={id:'compact',status:'completed',folder:{accountId:'test',path:'/Inbox'},startedAt:'2026-11-25T00:00:00Z',finishedAt:'2026-11-25T00:05:00Z',total:10,completed:10,scanning:0,counts:{clean:10,detected:0,incomplete:0,error:0},detail:'Done'}");
      await until("!document.getElementById('folder-progress').hidden");
      assert.equal(await evaluate("document.getElementById('folder-bar').hidden && document.getElementById('folder-stop').hidden && document.getElementById('folder-resume').hidden && document.getElementById('folder-detail').hidden"),true);
      assert.ok(await evaluate("document.getElementById('folder-status').textContent.includes('2026')"));
      await evaluate("testState.folderJob=null");
      await until("document.getElementById('folder-progress').hidden");
      assert.equal(await evaluate("document.querySelector('#results tr').cells.length"),4);
      assert.equal(await evaluate("document.querySelector('#results .row-actions').lastElementChild.classList.contains('danger')"),true);
      assert.equal(await evaluate("document.getElementById('bulk-execute').disabled"),true);
      await evaluate("sessionStorage.setItem('clam-open-settings','1')");
      await call("Page.navigate", {url:`http://127.0.0.1:${server.address().port}/options.html`});
      // The options page redirects: do not hold an evaluated promise in a
      // context that is about to be destroyed.
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          if (await evaluate("location.pathname==='/dashboard.html' && document.getElementById('panel-settings') && !document.getElementById('panel-settings').hidden")) break;
        } catch (error) {
          if (!/navigated|context|closed/i.test(error.message)) throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(await evaluate("!document.getElementById('panel-settings').hidden"), true);
      assert.equal(await evaluate("location.pathname"), "/dashboard.html");
      assert.equal(await evaluate("document.getElementById('settings-save').disabled"),true);
      await until("testState.lastHealth?.status==='ready'");
      await evaluate("window.goodHealth=testState.lastHealth;testState.lastHealth={status:'error',code:'windows_permissions',checkedAt:new Date().toISOString(),permissionDetails:{path:'Synthetic/Python',principal:'BU',rights:'0x1301bf'}}");
      await until("!document.getElementById('windows-permission-details').hidden");
      assert.equal(await evaluate("document.getElementById('acl-path').textContent"), "Synthetic/Python");
      assert.match(await evaluate("document.getElementById('acl-rights').textContent"), /0x1301bf/);
      await evaluate("testState.lastHealth=window.goodHealth");
      await until("document.getElementById('windows-permission-details').hidden");
      await evaluate("testState.lastHealth.definitionTimestamp=Date.now()/1000-4*86400");
      await until("!document.getElementById('definition-age-warning').hidden");
      assert.match(await evaluate("document.getElementById('definition-age-warning').textContent"), /FreshClam/);
      await evaluate("testState.lastHealth.definitionTimestamp=Date.now()/1000");
      await until("document.getElementById('definition-age-warning').hidden");
      await evaluate("document.getElementById('quiet-encrypted-zip').click();document.getElementById('idle-automatic').click()");
      assert.equal(await evaluate("!testState.settings.idleAutomatic && !document.getElementById('settings-save').disabled"),true);
      assert.equal(await evaluate("!window.dispatchEvent(new Event('beforeunload',{cancelable:true}))"),true);
      await evaluate("document.getElementById('tab-scan').click();new Promise(resolve=>setTimeout(resolve,2200))");
      await evaluate("document.getElementById('tab-settings').click()");
      assert.equal(await evaluate("document.getElementById('idle-automatic').checked && !testState.settings.idleAutomatic"),true);
      await evaluate("document.getElementById('settings-save').click()");
      await until("testState.settings.quietEncryptedZip===true && testState.settings.idleAutomatic===true && document.getElementById('settings-save').disabled");
      assert.equal(await evaluate("document.getElementById('settings-status').textContent"), language === "ja" ? "設定を保存しました。" : catalogs.en.mail170.message);
      assert.equal(await evaluate("!document.getElementById('operation-toast')"),true);
      assert.equal(await evaluate("window.dispatchEvent(new Event('beforeunload',{cancelable:true}))"),true);
      await evaluate("document.getElementById('idle-automatic').click();testState.settings.notifications=false");
      await evaluate("new Promise(resolve=>setTimeout(resolve,2200))");
      await evaluate("document.getElementById('settings-save').click()");
      await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
      assert.equal(await evaluate("testState.settings.idleAutomatic && !testState.settings.notifications && !document.getElementById('idle-automatic').checked"),true);
      await evaluate("document.getElementById('settings-discard').click()");
      assert.equal(await evaluate("document.getElementById('idle-automatic').checked && !document.getElementById('notifications').checked"),true);
      await evaluate("document.getElementById('notifications').click();document.getElementById('settings-save').click()");
      await until("testState.settings.notifications && document.getElementById('settings-save').disabled");
      await evaluate("failSettings=true;document.getElementById('idle-automatic').click();document.getElementById('settings-save').click()");
      await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
      assert.equal(await evaluate("!document.getElementById('idle-automatic').checked && testState.settings.idleAutomatic"),true);
      await evaluate("document.getElementById('settings-discard').click()");
      assert.equal(await evaluate("document.getElementById('idle-automatic').checked && document.getElementById('settings-save').disabled"),true);
      await evaluate("failSettings=false;document.getElementById('idle-automatic').click();document.getElementById('settings-save').click()");
      await until("testState.settings.idleAutomatic===false && !document.getElementById('idle-automatic').disabled");
      await evaluate("testState.idleWaiting=true;testState.idleState='compose';testState.incomingCount=7;testState.waitingCount=8;testState.oldestIncoming='2026-11-25T01:00:00Z'");
      const idleLabel = language === "ja" ? "検査待ち8件（メール作成中のため待機）" : "Queued: 8 (waiting while composing)";
      await until("document.getElementById('summary').textContent.includes(" + JSON.stringify(idleLabel) + ")");
      await evaluate("testState.idleState='unknown'");
      const unknownLabel = language === "ja" ? "操作状態の確認待ち" : "checking activity state";
      await until("document.getElementById('summary').textContent.includes(" + JSON.stringify(unknownLabel) + ")");
      await evaluate("testState.idleWaiting=false;testState.idleState='idle'");
      await until("!document.getElementById('summary').textContent.includes(" + JSON.stringify(idleLabel) + ") && document.getElementById('summary').textContent.includes('8')");
      await evaluate("testState.idleWaiting=false;testState.incomingCount=0;delete testState.waitingCount");
      await evaluate("testState.receiptRecovery={token:'synthetic',folders:[{accountId:'test',path:'/Recovery'}]}");
      await until("!document.getElementById('receipt-recovery').hidden && document.getElementById('receipt-folders').textContent.includes('Recovery')");
      await evaluate("document.getElementById('tab-results').click();document.getElementById('receipt-open-scan').click()");
      assert.equal(await evaluate("!document.getElementById('panel-scan').hidden"), true);
      await evaluate("document.getElementById('tab-results').click();document.getElementById('receipt-recovery-clear').click()");
      await until("document.getElementById('receipt-recovery').hidden");
      assert.equal(await evaluate("testCalls.filter(call=>['deletePermanently','deleteBatch','clearAll'].includes(call.type)).length"), 0);
      await change("filter","attention");
      await evaluate("window.ambiguousFixture=testState.records.find(r=>r.status==='incomplete');ambiguousFixture.unscannedReason='ambiguousMessage'");
      const rowSearch = language === "ja" ? "候補を探して検査" : catalogs.en.findRowCandidates.message;
      const searchButton = "[...document.querySelectorAll('#results button')].find(b=>b.textContent===" + JSON.stringify(rowSearch) + ")";
      await until(searchButton);
      await evaluate(searchButton + ".click()");
      await until("document.getElementById('locate-dialog').open && document.querySelector('#locate-rows button')?.textContent===" +
        JSON.stringify(language === "ja" ? "候補をすべて検査" : catalogs.en.scanAllCandidates.message));
      assert.equal(await evaluate("document.querySelectorAll('#locate-rows button').length"),2);
      assert.equal(await evaluate("document.getElementById('locate-continue').hidden"),true);
      await evaluate("document.querySelector('#locate-rows button').click()");
      await until("!document.getElementById('locate-dialog').open && !document.getElementById('find-attention').disabled");
      assert.equal(await evaluate("testCalls.some(c=>c.type==='scanCopies')"),true);
      await evaluate("delete ambiguousFixture.unscannedReason");
      await evaluate("window.bulkStart=testCalls.length;document.getElementById('find-attention').click()");
      await until("document.getElementById('find-attention-dialog').open && !document.getElementById('find-unique').hidden");
      const searches = await evaluate("testCalls.slice(bulkStart).filter(c=>c.type==='locateHistory'&&c.bulk).length");
      assert.ok(searches > 1);
      assert.equal(await evaluate("testCalls.slice(bulkStart).some(c=>c.type==='scanHistoryCandidate')"),false);
      await evaluate("document.getElementById('find-unique').click()");
      await until("document.querySelectorAll('#find-groups details').length===2 && document.getElementById('find-bar').hidden");
      assert.equal(await evaluate("testCalls.slice(bulkStart).filter(c=>c.type==='scanHistoryCandidate'&&c.bulk).length"),searches-1);
      await evaluate("const group=document.querySelector('#find-groups details'); group.open=true;group.querySelector('button').click()");
      await until("!document.getElementById('find-attention-dialog').open && !document.getElementById('delete-selected').disabled");
      assert.equal(await evaluate("testCalls.slice(bulkStart).some(c=>['deleteBatch','deletePermanently','reviewMany'].includes(c.type))"),false);
      await evaluate("document.getElementById('find-attention').click()");
      await until("document.querySelectorAll('#find-groups details').length===2 && document.getElementById('find-bar').hidden");
      await evaluate("const linked=document.querySelector('#find-groups details:last-child');linked.open=true;linked.querySelector('button').click()");
      await until("!document.getElementById('candidate-results-view').hidden && document.querySelectorAll('#results tr').length===1");
      assert.equal(await evaluate("document.querySelector('#results tr').dataset.status"),"clean");
      await evaluate("document.getElementById('find-back').click()");
      assert.equal(await evaluate("document.getElementById('filter').value"),"attention");
      await change("filter","all");
      await evaluate(`document.getElementById('tab-results').click();
        testState.folderJob={id:'ui-audit',status:'running',folder:{id:'inbox',accountId:'test',path:'/Inbox'},total:100,completed:0,discovered:100,scanning:1,counts:{clean:0,detected:0,incomplete:0,error:0}};`);
      await until("!document.getElementById('folder-progress').hidden");
      await evaluate("document.querySelectorAll('#results tr')[0].querySelector('input').click();document.querySelectorAll('#results tr')[3].querySelector('input').click()");
      assert.equal(await evaluate("document.getElementById('quarantine-selected').disabled && document.getElementById('review-selected').disabled && !document.getElementById('result-action-wait').hidden"), true);
      await evaluate("testState.folderJob=null;document.getElementById('deselect').click()");
      await until("document.getElementById('folder-progress').hidden");
      await evaluate("window.auditOldTime=testState.records.find(r=>r.key==='r1').updatedAt;window.auditFocus=document.querySelectorAll('#results tr')[1].querySelector('input');auditFocus.focus();testState.records.find(r=>r.key==='r1').updatedAt=new Date(Date.now()+60000).toISOString()");
      await until("auditFocus.closest('tr')===document.querySelector('#results tr')");
      assert.equal(await evaluate("document.activeElement===auditFocus"), true);
      await evaluate("testState.records.find(r=>r.key==='r1').updatedAt=auditOldTime");
      await until("auditFocus.closest('tr')===document.querySelectorAll('#results tr')[1]");
      await evaluate("document.getElementById('tab-settings').click();document.getElementById('scan-mailMiB').value='4';document.getElementById('scan-mailMiB').dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('settings-save').click()");
      assert.equal(await evaluate("document.getElementById('scan-mailMiB').getAttribute('aria-invalid')"), 'true');
      await evaluate("document.getElementById('scan-mailMiB').blur();new Promise(resolve=>setTimeout(resolve,2200))");
      assert.equal(await evaluate("document.getElementById('scan-mailMiB').value"), '4');
      assert.equal(await evaluate("document.getElementById('scan-mailMiB-error').textContent.includes('5') && document.getElementById('scan-mailMiB-error').textContent.includes('100')"), true);
      await change('scan-mailMiB','25');
      await until("!document.getElementById('scan-mailMiB').disabled && !document.getElementById('scan-mailMiB').hasAttribute('aria-invalid')");
      await evaluate("document.getElementById('tab-scan').click()");
      await evaluate("document.getElementById('tab-results').click();window.singleStart=testCalls.length;holdDeletePreparation=true;releaseDeletePreparation=false;window.realTimeout=window.setTimeout;window.setTimeout=(fn,ms,...args)=>realTimeout(fn,ms===60000?500:ms,...args);document.querySelector('#results .row-actions .danger:not([hidden])').click()");
      assert.equal(await evaluate("document.getElementById('delete-dialog').open && document.getElementById('delete-confirm').disabled"), true);
      await until("!document.getElementById('delete-dialog').open && !document.getElementById('message-dialog').open && document.querySelector('#panel-results .operation-error').textContent.includes('60')");
      await until("!document.querySelector('#results .row-actions .danger:not([hidden])').disabled");
      assert.equal(await evaluate("testCalls.slice(singleStart).some(c=>c.type==='cancelDeletePreparation') && !testCalls.slice(singleStart).some(c=>c.type==='deleteBatch')"), true);
      await evaluate("window.setTimeout=realTimeout;holdDeletePreparation=false;document.querySelector('#panel-results .operation-error button:last-child').click()");
      await evaluate("document.getElementById('tab-results').click();document.getElementById('select-page').click();holdDeletePreparation=true;releaseDeletePreparation=false;document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
      assert.equal(await evaluate("document.getElementById('delete-dialog').open"),true);
      assert.equal(await evaluate("document.getElementById('delete-ack').disabled && document.getElementById('delete-confirm').disabled"),true);
      await until("testState.batch?.preparationId && document.getElementById('delete-dialog').open");
      await evaluate("testState.batch.completed=2");
      await until("document.getElementById('delete-preparation-bar').value===2");
      const preparationImage=await call('Page.captureScreenshot',{format:'png'});
      await writeFile(path.join(output, 'ui-delete-preparation-'+language+'.png'),Buffer.from(preparationImage.data,'base64'));
      assert.equal(await evaluate("testCalls.some(call=>call.type==='deleteBatch')"),false);
      await evaluate("document.getElementById('delete-cancel').click()");
      await until("!document.getElementById('delete-selected').disabled");
      assert.equal(await evaluate("testCalls.some(call=>call.type==='cancelDeletePreparation') && !document.getElementById('delete-dialog').open"),true);
      await evaluate("holdDeletePreparation=true;releaseDeletePreparation=false;testState.batch=null;window.prepCloseCount=0;document.getElementById('delete-dialog').addEventListener('close',()=>prepCloseCount++);document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
      await until("testState.batch?.active");
      await evaluate("releaseDeletePreparation=true");
      await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
      assert.equal(await evaluate("prepCloseCount"),0);
      assert.equal(await evaluate("document.querySelectorAll('#delete-targets li').length>0 && document.getElementById('delete-confirm').disabled"),true);
      await evaluate("document.getElementById('delete-cancel').click()");
      await until("!document.getElementById('delete-selected').disabled");
      await evaluate("holdDeletePreparation=true;releaseDeletePreparation=false;ignorePreparationCancel=true;testState.batch=null;window.lateCancelStart=testCalls.length;document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
      await until("testState.batch?.active");
      await evaluate("document.getElementById('delete-cancel').click();releaseDeletePreparation=true");
      await until("!document.getElementById('delete-selected').disabled");
      assert.equal(await evaluate("!document.getElementById('delete-dialog').open && testCalls.slice(lateCancelStart).some(call=>call.type==='cancelDeleteBatch')"),true);
      await evaluate("ignorePreparationCancel=false");
      await evaluate("holdDeletePreparation=false;window.lookupFailure=testCalls.filter(c=>c.type==='prepareDeleteBatch').at(-1).keys[0];window.lookupStart=testCalls.length;document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
      await until("document.getElementById('locate-dialog').open");
      assert.equal(await evaluate("document.getElementById('locate-continue').disabled"),true);
      await evaluate("document.querySelector('#locate-rows button').click()");
      await until("document.querySelector('#locate-rows button').textContent.includes('Archive')");
      await evaluate("document.querySelector('#locate-rows button').click()");
      await until("!document.getElementById('locate-continue').disabled");
      await evaluate("document.getElementById('locate-continue').click()");
      await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
      assert.equal(await evaluate("testCalls.filter(c=>c.type==='prepareDeleteBatch').at(-1).keys.includes(lookupFailure)"),false);
      assert.equal(await evaluate("testCalls.slice(lookupStart).some(c=>c.type==='deleteBatch')"),false);
      await evaluate("window.lookupFailure=null;document.getElementById('delete-cancel').click()");
      await until("!document.getElementById('delete-selected').disabled");
      // Foreground failures remain visible after the dialog closes, with no unsafe deletion.
      await evaluate("holdDeletePreparation=false;testState.batch=null;failPrepareDelete=true;window.scrollTo(0,document.body.scrollHeight);document.getElementById('bulk-execute').focus();document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
      await until("document.getElementById('message-dialog').open");
      assert.equal(await evaluate("document.getElementById('message-dialog').getAttribute('role')==='alertdialog' && document.activeElement.id==='message-close'"),true);
      assert.equal(await evaluate("getComputedStyle(document.querySelector('#panel-results .operation-error')).visibility"), "hidden");
      assert.equal(await evaluate("document.getElementById('message-detail').textContent.includes('synthetic content mismatch') && !document.querySelector('#message-dialog img') && !window.bad"),true);
      assert.equal(await evaluate("document.getElementById('message-guidance').textContent.includes("+JSON.stringify(language==='ja'?'削除していません':'No messages have been deleted')+")"),true);

      const errorImage=await call('Page.captureScreenshot',{format:'png'});
      await writeFile(path.join(output, 'ui-operation-error-'+language+'.png'),Buffer.from(errorImage.data,'base64'));
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await until("!document.getElementById('message-dialog').open && !document.getElementById('delete-selected').disabled");
      assert.equal(await evaluate("document.activeElement.id==='bulk-execute'"),true);
      assert.equal(await evaluate("!document.querySelector('#panel-results .operation-error').hidden && document.querySelector('#panel-results .operation-error').textContent.includes('synthetic content mismatch')"),true);
      await evaluate("document.querySelector('#panel-results .operation-error button').click()");
      await dismissMessage();
      await until("!document.getElementById('delete-selected').disabled");
      // A long persistent notice must not cover keyboard focus on a small viewport.
      await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
      await evaluate("document.getElementById('tab-settings').click();document.getElementById('notifications').focus()");
      for (let step = 0; step < 60 && await evaluate("document.activeElement.id!=='health'"); step++) {
        await call("Input.dispatchKeyEvent", {type:"keyDown",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
        await call("Input.dispatchKeyEvent", {type:"keyUp",key:"Tab",code:"Tab",windowsVirtualKeyCode:9});
      }
      assert.equal(await evaluate("document.activeElement.id==='health'"), true);
      assert.equal(await evaluate(`(() => {
        const button=document.getElementById('health'), r=button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      })()`), true);
      await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await evaluate("document.getElementById('tab-results').click()");
      await evaluate("failPrepareDelete=false;failRetry=true;document.querySelector('#results tr button:nth-child(2)').focus();document.querySelector('#results tr button:nth-child(2)').click()");
      await until("document.getElementById('message-dialog').open && document.getElementById('message-detail').textContent.includes('synthetic retry failure')");
      await dismissMessage();
      await until("!document.getElementById('delete-selected').disabled");
      await evaluate("failRetry=false");
      await evaluate("failPrepareDelete=false;document.getElementById('tab-settings').click();failSettings=true;document.getElementById('notifications').click();document.getElementById('settings-save').click()");
      await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
      assert.equal(await evaluate("document.getElementById('settings-status').textContent.includes('synthetic storage failure')"),true);
      await evaluate("document.getElementById('settings-discard').click();failSettings=false;failRefresh=true");
      await until("!document.getElementById('background-error').hidden");
      assert.equal(await evaluate("!document.getElementById('message-dialog').open"),true);
      await evaluate("failRefresh=false;document.getElementById('background-retry').click()");
      await until("document.getElementById('background-error').hidden && !document.getElementById('background-retry').disabled");
      assert.equal(await evaluate("!document.getElementById('operation-toast') && !document.getElementById('message-dialog').open"),true);
      await until("!document.getElementById('action-status').textContent", 6500);
      await evaluate("holdDeletePreparation=false;releaseDeletePreparation=true;testState.batch=null;document.getElementById('deselect').click();document.getElementById('tab-scan').click()");
      assert.deepEqual(await evaluate(`(async () => {
        const {syncQuarantineSettings} = await import('./quarantine-ui.mjs');
        const original = document.getElementById('quarantine-settings');
        const host = document.createElement('div');
        original.id = 'saved-quarantine-settings'; host.id = 'quarantine-settings'; document.body.append(host);
        try {
          const accounts = [{id:'perf',name:'Synthetic account'}];
          const folders = Array.from({length:5000},(_,index)=>({id:'f'+index,accountId:'perf',path:'/Folder'+index,displayNames:['Synthetic','Folder '+index]}));
          let visits = 0;
          Object.defineProperty(folders, Symbol.iterator, {value:function*(){visits++;yield* Array.prototype.values.call(this);}});
          const settings = {quarantine:{perf:{folderId:'f3',path:'/Folder3',auto:true}}};
          syncQuarantineSettings(settings,accounts,folders);
          const select=host.querySelector('select'), option=select.options[4];
          syncQuarantineSettings(settings,accounts,folders);
          const cached=visits===1 && select.options[4]===option && select.value==='f3' && host.querySelector('input').checked;
          const changed=folders.map(folder=>({...folder})); changed[3].displayNames=['Renamed folder'];
          syncQuarantineSettings(settings,accounts,changed);
          const renamed=select.options[4].textContent==='Renamed folder';
          syncQuarantineSettings({quarantine:{perf:{folderId:'missing',path:'/Missing',auto:false}}},accounts,changed);
          return [cached,renamed,select.value==='missing' && !host.querySelector('input').checked];
        } finally {host.remove();original.id='quarantine-settings';}
      })()`),[true,true,true]);
      assert.deepEqual(await evaluate("[...document.querySelectorAll('[role=tab]')].map(tab=>tab.id)"), ['tab-scan','tab-results','tab-settings','tab-help']);
      assert.equal(await evaluate("document.getElementById('panel-scan').hidden"), false);
      assert.equal(await evaluate("document.title"), language === 'ja' ? 'ClamAV メール検査' : 'ClamAV Mail Check');
      assert.equal(await evaluate("document.querySelector('header h1').textContent"), language === 'ja' ? 'ClamAV メール検査' : 'ClamAV Mail Check');
      assert.equal(await evaluate("document.getElementById('tab-setup')"), null);
      assert.equal(await evaluate("document.getElementById('panel-uninstall')"), null);
      assert.match(await evaluate("document.getElementById('clamav-install-guide').textContent"), process.argv.includes("--mac")
        ? (language === 'ja' ? /別の補助プログラムや常駐サービスは不要/ : /No separate helper or background service/)
        : (language === 'ja' ? /別の補助プログラムの導入は不要/ : /No separate helper program/));
      if (process.argv.includes("--mac")) {
        const guide = await evaluate("document.getElementById('clamav-install-guide').textContent");
        assert.match(guide, /brew install clamav python/);
        assert.match(guide, process.argv.includes("--intel") ? /\/usr\/local\/var\/lib\/clamav/ : /\/opt\/homebrew\/var\/lib\/clamav/);
        assert.match(guide, /set -C/);
        assert.doesNotMatch(guide, /sudo apt|brew services|xattr|spctl/);
      }
      assert.equal(await evaluate("document.getElementById('review-note')"), null);
      assert.equal(await evaluate("document.getElementById('helper-task')"), null);
      assert.equal(await evaluate("document.getElementById('direct-backup')"), null);
      assert.equal(await evaluate("document.getElementById('setup-dot').parentElement.id"), 'tab-settings');
      assert.equal(await evaluate("document.getElementById('setup-dot').hidden"), true);
      await evaluate("document.getElementById('tab-settings').click()");
      assert.equal(await evaluate("document.getElementById('settings-form').compareDocumentPosition(document.getElementById('connection-title')) & Node.DOCUMENT_POSITION_FOLLOWING"), 4);
      assert.doesNotMatch(await evaluate("document.body.innerText"), /synthetic.*backup/);
      await evaluate("document.getElementById('health').click()");
      await until("!document.getElementById('health').disabled");
      await evaluate("document.getElementById('tab-settings').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))");
      assert.equal(await evaluate("document.activeElement.id"), 'tab-help');
      await evaluate("document.getElementById('tab-help').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))");
      assert.equal(await evaluate("document.activeElement.id"), 'tab-scan');
      await evaluate("testState.installation.healthy=false;testState.installation.clamavCode='direct_unavailable';testState.installation.detail='Synthetic connection failure';testState.lastHealth={status:'error',code:'direct_unavailable',detail:'Synthetic connection failure',checkedAt:new Date().toISOString()};testState.setupRequest='connection-warning'");
      await until("!document.getElementById('setup-dot').hidden && document.getElementById('tab-settings').getAttribute('aria-selected')==='true'");
      assert.equal(await evaluate("document.activeElement.id"), 'connection-title');
      assert.equal(await evaluate("document.getElementById('connection-title').closest('section').classList.contains('needs-action')"), true);
      await evaluate("document.getElementById('tab-scan').click();document.getElementById('tab-settings').click()");
      assert.equal(await evaluate("document.activeElement.id"), 'connection-title');
      await evaluate("testState.installation.healthy=true;testState.installation.clamavCode='ready';testState.setupRequest=null;document.getElementById('health').click()");
      await until("!document.getElementById('health').disabled && document.getElementById('setup-dot').hidden");
      for (const [width, height, label] of [[1280,1000,'desktop'],[390,844,'mobile']]) {
        await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        const picture = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        await writeFile(path.join(output, 'ui-direct-' + language + '-' + label + '.png'), Buffer.from(picture.data, "base64"));
      }
      await evaluate(`
        const record = testState.records.find(record => record.status === 'detected');
        record.lastResult = { status: 'detected', detail: 'previous result', signatures: ['Synthetic.Retained'] };
        record.lastAttempt = { status: 'error', detail: 'synthetic retry failure' };
        document.getElementById('tab-results').click();
        document.getElementById('search').value = 'synthetic retry failure';
        document.getElementById('search').dispatchEvent(new Event('input',{bubbles:true}));
      `);
      await until("document.getElementById('results').innerText.includes('synthetic retry failure')");
      assert.match(await evaluate("document.getElementById('results').innerText"), /Synthetic.Retained/);
      assert.match(await evaluate("document.getElementById('results').innerText"), language === 'ja' ? /今回の再検査/ : /Latest rescan/);
      await evaluate("document.getElementById('search').value=''; document.getElementById('search').dispatchEvent(new Event('input',{bubbles:true}))");
      await evaluate("window.recoveryBefore=JSON.stringify(testState.records);testState.startupFailure=true;document.getElementById('tab-scan').click()");
      await until("document.getElementById('health-result').textContent.includes('synthetic startup storage failure') && !document.getElementById('panel-settings').hidden");
      assert.equal(await evaluate("document.getElementById('notifications').disabled"),true);
      assert.equal(await evaluate("document.getElementById('health').disabled"),false);
      assert.match(await evaluate("document.getElementById('health-result').textContent"),language==='ja'?/再試行/:/retry/);
      await evaluate("document.getElementById('health').click()");
      await until("!document.getElementById('health').disabled && !document.getElementById('notifications').disabled");
      assert.equal(await evaluate("JSON.stringify(testState.records)===recoveryBefore"),true);
      await evaluate("document.getElementById('tab-results').click(); document.querySelector('#results tr button.danger').click()");
      await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
      assert.equal(await evaluate("document.activeElement.id"), "delete-cancel");
      await evaluate("document.getElementById('delete-cancel').click()");
      await until("!document.querySelector('#results tr button.danger').disabled");
      assert.equal(await evaluate("testCalls.some(call => call.type === 'permission')"), false);
      await change("scan-account","test");
      await evaluate("window.fixtureFolderOverride=[{id:'inbox',accountId:'test',path:'/Inbox',displayNames:['Indexed folder refresh']}];document.getElementById('tab-scan').click();document.getElementById('reload-folders').click()");
      await until("!document.getElementById('reload-folders').disabled");
      await evaluate("document.getElementById('tab-results').click();document.getElementById('search').value='Indexed folder refresh';document.getElementById('search').dispatchEvent(new Event('input',{bubbles:true}))");
      assert.equal(await evaluate("document.querySelectorAll('#results tr').length>0"), true);
      await evaluate("window.fixtureFolderOverride=[];document.getElementById('tab-scan').click();document.getElementById('reload-folders').click()");
      await until("!document.getElementById('reload-folders').disabled");
      assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 0);
      await evaluate("window.fixtureFolderOverride=null;document.getElementById('reload-folders').click()");
      await until("!document.getElementById('reload-folders').disabled");
      await evaluate("document.getElementById('search').value='';document.getElementById('reset-filters').click();document.getElementById('select-page').checked=true;document.getElementById('select-page').dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('filter').value='clean';document.getElementById('account-filter').value='other';document.getElementById('search').value='stale search';document.getElementById('folder-only').checked=true;document.getElementById('folder-only').dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('tab-scan').click();testState.resultsFilter='attention';testState.resultsRequest='toolbar-'+" + JSON.stringify(language));
      await until("document.getElementById('filter').value==='attention'&&!document.getElementById('panel-results').hidden");
      assert.deepEqual(await evaluate("[document.getElementById('account-filter').value,document.getElementById('search').value,document.getElementById('folder-only').checked,document.getElementById('select-page').checked]"), ['all','',false,false]);
      assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 3);
      await evaluate("document.getElementById('filter').value='all';document.getElementById('filter').dispatchEvent(new Event('change',{bubbles:true}))");
      await new Promise(resolve => setTimeout(resolve,2200));
      assert.equal(await evaluate("document.getElementById('filter').value"),'all');
      await evaluate("testState.resultsRequest='toolbar-again-'+" + JSON.stringify(language));
      await until("document.getElementById('filter').value==='attention'");
      await evaluate("document.getElementById('reset-filters').click();window.forgetBefore=testState.records.length;window.forgetCallStart=testCalls.length;document.querySelector('#results .forget-action').click()");
      await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
      assert.equal(await evaluate("document.querySelectorAll('#delete-targets li').length"), 1);
      assert.equal(await evaluate("document.activeElement.id"), 'delete-cancel');
      assert.match(await evaluate("document.getElementById('delete-warning').textContent"), language==='ja'?/メール本体は残ります/:/Messages themselves will remain/i);
      await evaluate("document.getElementById('delete-cancel').click()");
      await until("!document.querySelector('#results .forget-action').disabled");
      assert.equal(await evaluate("testState.records.length===forgetBefore"),true);
      await evaluate("document.querySelector('#results .forget-action').click()");
      await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
      await evaluate("document.getElementById('delete-ack').click();document.getElementById('delete-confirm').click()");
      await until("testState.records.length===forgetBefore-1&&!document.getElementById('filter').disabled");
      assert.equal(await evaluate("testCalls.filter(call=>call.type==='prepareForget').at(-1).keys.length"),1);
      assert.equal(await evaluate("testCalls.slice(forgetCallStart).some(call=>['prepareDelete','deletePermanently','deleteBatch','permission'].includes(call.type))"),false);
      assert.equal(await evaluate("document.querySelector('#results tr[data-status=queued] .forget-action').hidden"),true);
      assert.equal(await evaluate("document.querySelector('#results tr[data-status=deleted] .forget-action').hidden"),false);
      await evaluate("document.getElementById('tab-help').click()");
      assert.doesNotMatch(await evaluate("document.getElementById('panel-help').innerText"), /Terminal/);
      assert.match(await evaluate("document.getElementById('panel-help').innerText"), language === 'ja' ? /アドオンマネージャー/ : /Add-ons Manager/);
      assert.equal(await evaluate("testCalls.some(call=>call.type==='helperPlan'||call.type==='uninstallSelf')"), false);
    }
    await evaluate("sessionStorage.setItem('fixture-open-attention','yes')");
    await call("Page.reload");
    await until("document.getElementById('filter').value==='attention'&&!document.getElementById('panel-results').hidden&&document.querySelectorAll('#results tr').length===3");
    await evaluate("sessionStorage.removeItem('fixture-open-attention')");
    console.log("Direct UI: passed (Japanese/English, four tabs, settings connection status and alerts, keyboard navigation, no backup path, desktop/mobile, required permissions, deletion confirmation, concise help)");
  } else {
  await until("document.querySelectorAll('#results tr').length === 50");
  assert.equal(await evaluate("document.querySelectorAll('[role=tab]').length"), 6);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[role=tab]')].map(tab => tab.id)"),
    ["tab-scan", "tab-results", "tab-settings", "tab-setup", "tab-uninstall", "tab-help"]);
  assert.equal(await evaluate("document.getElementById('panel-scan').hidden"), false);
  assert.equal(await evaluate("document.getElementById('scan-selection')"), null);
  await evaluate("document.getElementById('tab-help').click()");
  assert.match(await evaluate("document.getElementById('panel-help').textContent"), /検査範囲/);
  assert.equal(await evaluate("document.querySelector('#panel-results [data-i18n=mail300]')"), null);
  assert.equal(await evaluate("document.querySelector('#panel-help [data-i18n=mail300]') !== null"), true);

  assert.match(await evaluate("document.getElementById('panel-help').textContent"), /セットアップ/);
  assert.match(await evaluate("document.getElementById('panel-help').textContent"), /アンインストール/);
  await evaluate("document.querySelector('[data-open-tab=uninstall]').click()");
  assert.equal(await evaluate("document.getElementById('panel-uninstall').hidden"), false);
  assert.equal(await evaluate("document.getElementById('uninstall-steps').hidden"), true);
  assert.equal(await evaluate("testCalls.some(call => call.type === 'helperPlan' || call.type === 'helperApply')"), false);
  await evaluate("document.getElementById('tab-uninstall').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))");
  assert.equal(await evaluate("document.activeElement.id"), "tab-help");
  await evaluate("document.getElementById('tab-help').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))");
  assert.equal(await evaluate("document.activeElement.id"), "tab-scan");
  await evaluate("document.getElementById('tab-results').click()");
  await evaluate("window.scrollTo(0, 600)");
  assert.ok(await evaluate("Math.abs(document.querySelector('.tabs').getBoundingClientRect().top) < 1"));
  assert.ok(await evaluate("document.querySelector('header').getBoundingClientRect().bottom < 0"));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.tabs')).backgroundColor === getComputedStyle(document.body).backgroundColor"), true);
  await evaluate("window.scrollTo(0, 0)");


  assert.equal(await evaluate("document.getElementById('panel-settings').hidden"), true);
  assert.equal(await evaluate("document.querySelectorAll('#results img').length"), 0);
  assert.match(await evaluate("document.getElementById('results').textContent"), /<img/);
  await evaluate("document.querySelector('#results input').click()");
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /1件/);
  await evaluate("document.getElementById('next-page').click()");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 11);
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /1件.*画面外1件/);
  await evaluate("document.getElementById('previous-page').click()");
  await evaluate("document.getElementById('select-page').click()");
  assert.equal(await evaluate("document.getElementById('select-filtered').hidden"), false);
  await evaluate("document.getElementById('select-filtered').click()");
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /60件/);
  assert.equal(await evaluate("document.getElementById('retry-selected').disabled"),false);
  assert.equal(await evaluate("document.getElementById('forget-selected').disabled"),false);
  await evaluate("testState.records.push(makeRecord('new-fixed', 'clean'))");
  await until("document.getElementById('summary').textContent.includes('履歴62件')");
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /60件/);
  await evaluate("testState.records = testState.records.filter(record => record.key !== 'new-fixed'); document.getElementById('deselect').click()");
  await change("filter", "detected");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 2);
  await change("account-filter", "other");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 1);
  await change("search", "not found", "input");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 0);
  assert.equal(await evaluate("document.getElementById('empty-results').hidden"), false);
  await evaluate("document.getElementById('reset-filters').click()");
  await evaluate("document.getElementById('select-page').click()");
  assert.equal(await evaluate("document.getElementById('delete-selected').disabled"), false);
  await change("filter", "detected");
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /0件/);
  await evaluate("document.getElementById('tab-results').focus(); document.getElementById('tab-results').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))");
  assert.equal(await evaluate("document.getElementById('panel-results').hidden"), true);
  assert.equal(await evaluate("document.activeElement.id"), "tab-settings");
  assert.equal(await evaluate("document.querySelector('#panel-settings #health')"), null);
  await evaluate("document.getElementById('tab-setup').click(); document.getElementById('health').click()");
  await until("document.getElementById('health-result').textContent.includes('ClamAV test') && !document.getElementById('health').disabled");
  await evaluate("document.getElementById('tab-settings').click()");
  assert.equal(await evaluate("document.getElementById('settings-save').disabled"), true);
  assert.equal(await evaluate("document.getElementById('enabled')"), null);
  assert.equal(await evaluate("document.getElementById('automatic-status')"), null);
  assert.equal(await evaluate("document.getElementById('cancel-paused-queue')"), null);
  assert.equal(await evaluate("document.getElementById('clear')"), null);
  assert.equal(await evaluate("document.getElementById('forget-selected').closest('[role=tabpanel]').id"), "panel-results");
  await evaluate("document.querySelector('#accounts input').click();document.getElementById('settings-save').click()");
  await until("testState.settings.enabled && testState.settings.accountIds.length===1 && document.getElementById('settings-save').disabled");
  await evaluate("failSettings=true;document.querySelector('#accounts input').click();document.getElementById('settings-save').click()");
  await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
  assert.equal(await evaluate("!document.querySelector('#accounts input').checked && testState.settings.enabled"),true);
  await evaluate("document.getElementById('settings-discard').click();failSettings=false;document.querySelector('#accounts input').click();document.getElementById('settings-save').click()");
  await until("!testState.settings.enabled && testState.settings.accountIds.length===0 && !document.getElementById('notifications').disabled");
  assert.equal(await evaluate("document.getElementById('enabled')"), null);
  assert.match(await evaluate("document.getElementById('health-result').textContent"), /最終接続確認.*応答あり/);
  await evaluate("testState.lastScan = { checkedAt: new Date().toISOString(), engine: 'ClamAV actual (clamd)', status: 'clean' }; document.getElementById('tab-setup').click(); document.getElementById('health').click()");
  await until("document.getElementById('last-scan-result').textContent.includes('clamd') && !document.getElementById('health').disabled");

  const settingsImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-settings.png"), Buffer.from(settingsImage.data, "base64"));
  assert.equal(await evaluate("document.getElementById('allow-delete')"), null);
  await evaluate("document.getElementById('tab-results').click(); document.getElementById('select-page').click(); permissionGranted = false; document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await dismissMessage();
  await until("document.querySelector('#panel-results .operation-error').textContent.includes('許可されなかった') && !document.getElementById('delete-selected').disabled");
  assert.equal(await evaluate("document.getElementById('delete-dialog').open"), false);
  assert.equal(await evaluate("testCalls.some(call => call.type === 'prepareDeleteBatch' || call.type === 'deleteBatch')"), false);
  await evaluate("permissionGranted = true; document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'permission')"), true);
  assert.equal(await evaluate("testCalls.findIndex(call => call.type === 'permission') < testCalls.findIndex(call => call.type === 'prepareDeleteBatch')"), true);
  assert.equal(await evaluate("document.querySelectorAll('#delete-targets li').length"), 2);
  assert.equal(await evaluate("document.querySelectorAll('#delete-targets img').length"), 0);
  assert.equal(await evaluate("document.activeElement.id"), "delete-cancel");
  assert.equal(await evaluate("document.getElementById('delete-confirm').disabled"), true);
  await evaluate("document.getElementById('delete-cancel').click()");
  await until("testCalls.some(call => call.type === 'cancelDeleteBatch') && !document.getElementById('delete-selected').disabled");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'deleteBatch')"), false);

  const desktop = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-desktop.png"), Buffer.from(desktop.data, "base64"));
  await evaluate("document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  await evaluate("document.getElementById('delete-ack').click(); document.getElementById('delete-confirm').click()");
  await until("document.getElementById('message-detail').textContent.includes('完全削除1通')");
  await dismissMessage();
  await until("!document.getElementById('delete-selected').disabled");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 1);
  assert.match(await evaluate("document.getElementById('batch-report').textContent"), /模擬の削除失敗/);
  const singlePrepares = await evaluate("testCalls.filter(call => call.type === 'prepareDeleteBatch').length");
  await evaluate("permissionGranted = false; document.querySelector('#results button:last-child').click()");
  await dismissMessage();
  await until("document.querySelector('#panel-results .operation-error').textContent.includes('許可されなかった') && !document.querySelector('#results button:last-child').disabled");
  assert.equal(await evaluate("testCalls.filter(call => call.type === 'prepareDeleteBatch').length"), singlePrepares);
  assert.equal(await evaluate("document.getElementById('delete-dialog').open"), false);
  await evaluate("permissionGranted = true; document.querySelector('#results button:last-child').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  await evaluate("document.getElementById('delete-ack').click(); document.getElementById('delete-confirm').click()");
  await until("document.getElementById('action-status').textContent.includes('対象メールを完全削除')");
  await change("filter", "deleted");
  assert.equal(await evaluate("document.querySelector('#results button').disabled"), true);
  await change("filter", "clean");
  assert.notEqual(await evaluate("getComputedStyle(document.querySelector('#results button:last-child')).display"), "none");
  assert.equal(await evaluate("document.querySelector('#results button:last-child').disabled"), false);
  await evaluate("testState.records.find(record => record.key === 'r3').sha256 = null");
  await change("filter", "incomplete");
  await evaluate("document.getElementById('select-page').click()");
  assert.equal(await evaluate("document.getElementById('delete-selected').disabled"), false);
  await evaluate("document.getElementById('bulk-action').value='delete-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  assert.equal(await evaluate("document.querySelectorAll('#delete-targets li').length"), 1);
  assert.match(await evaluate("document.getElementById('delete-targets').textContent"), /一部または全部が未検査/);
  await evaluate("document.getElementById('delete-cancel').click()");
  await until("!document.getElementById('delete-dialog').open && !document.getElementById('delete-selected').disabled");
  await change("filter", "clean");

  await evaluate("document.querySelector('#results input').click(); document.getElementById('bulk-action').value='retry-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("testCalls.some(call => call.type === 'retryMany') && !document.getElementById('filter').disabled");
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  const mobile = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-mobile.png"), Buffer.from(mobile.data, "base64"));
  await evaluate("document.getElementById('tab-results').click(); document.getElementById('reset-filters').click(); document.getElementById('select-page').click(); if (!document.getElementById('select-filtered').hidden) document.getElementById('select-filtered').click(); document.getElementById('bulk-action').value='forget-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  assert.match(await evaluate("document.getElementById('delete-warning').textContent"), /メール本体は残ります/);
  await evaluate("document.getElementById('delete-ack').click(); document.getElementById('delete-confirm').click()");
  await until("testCalls.some(call => call.type === 'forgetMany') && !document.getElementById('filter').disabled");
  await evaluate("document.getElementById('tab-scan').click()");
  await until("document.getElementById('scan-account').options.length === 3");
  await change("scan-account", "test");
  await evaluate("document.querySelector('#folder-options input[value=inbox]').click()");
  assert.match(await evaluate("document.getElementById('scan-target-label').textContent"), /テストアカウント.*1フォルダー/);
  assert.equal(await evaluate("document.querySelector('#folder-options input[value=other-inbox]')"), null);
  assert.equal(await evaluate("document.querySelector('#folder-options input[value=spam]').parentElement.textContent"), "受信トレイ › 迷惑メール");
  await evaluate("document.getElementById('folder-search').value = '迷惑'; document.getElementById('folder-search').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate("document.querySelectorAll('#folder-options input').length"), 1);
  await evaluate("document.getElementById('folder-select-visible').click()");
  assert.match(await evaluate("document.getElementById('folder-selection-count').textContent"), /選択2.*表示外の選択1/);
  await evaluate("document.getElementById('folder-search').value = '見つからない'; document.getElementById('folder-search').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate("document.querySelectorAll('#folder-options input').length"), 0);
  assert.match(await evaluate("document.getElementById('folder-selection-count').textContent"), /選択2.*表示外の選択2/);
  await evaluate("document.getElementById('folder-search').value = ''; document.getElementById('folder-search').dispatchEvent(new Event('input'))");
  assert.equal(await evaluate("document.querySelectorAll('#folder-options input:checked').length"), 2);

  await evaluate("document.getElementById('scan-folder').click()");
  await until("document.getElementById('folder-dialog').open");
  assert.equal(await evaluate("document.getElementById('folder-subfolders').checked"), false);
  assert.equal(await evaluate("document.querySelectorAll('#folder-target-list li').length"), 2);
  assert.deepEqual(await evaluate("testCalls.find(call => call.type === 'folderContext').folderIds"), ["inbox", "spam"]);

  assert.equal(await evaluate("document.activeElement.id"), "folder-cancel");
  await evaluate("document.getElementById('folder-cancel').click()");
  await until("testCalls.some(call => call.type === 'folderCancel')");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'folderStart')"), false);
  await evaluate("document.getElementById('scan-folder').click()");
  await until("document.getElementById('folder-dialog').open");
  await evaluate("document.getElementById('folder-subfolders').click(); document.getElementById('folder-confirm').click()");
  await until("!document.getElementById('folder-progress').hidden && !document.getElementById('folder-stop').disabled");
  assert.equal(await evaluate("document.getElementById('folder-bar').hasAttribute('value')"), false);
  assert.match(await evaluate("document.getElementById('folder-status').textContent"), /対象10件/);
  assert.equal(await evaluate("testCalls.find(call => call.type === 'folderStart').includeSubfolders"), true);
  await evaluate(`testState.folderJob = { ...testState.folderJob, status: 'running', total: 100, completed: 25, scanning: 1,
    counts: { clean: 20, detected: 2, incomplete: 1, error: 2 }, detail: '1通ずつ検査しています。' };
    testState.records.push({ key: 'folder-result', status: 'clean', sha256: 'hash', folderJobId: 'folder-job',
      updatedAt: new Date().toISOString(), locator: { accountId: 'test', author: '送信者', subject: 'フォルダー検査結果' },
      signatures: [], detail: '未検出' }); document.getElementById('health').click();`);
  await until("document.getElementById('folder-status').textContent.includes('25 / 100') && !document.getElementById('folder-results').disabled");
  assert.equal(await evaluate("document.getElementById('folder-bar').value"), 25);
  assert.equal(await evaluate("document.getElementById('folder-bar').max"), 100);
  assert.match(await evaluate("document.getElementById('folder-counts').textContent"), /検出2件/);
  await change("scan-account", "other");
  assert.equal(await evaluate("document.querySelectorAll('#folder-options input:checked').length"), 0);
  await change("scan-account", "test");
  await evaluate("document.getElementById('folder-select-visible').click(); document.getElementById('folder-clear-selection').click()");
  assert.equal(await evaluate("document.querySelectorAll('#folder-options input:checked').length"), 0);
  const scanImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-scan.png"), Buffer.from(scanImage.data, "base64"));
  await evaluate("document.getElementById('folder-results').click()");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 1);
  assert.match(await evaluate("document.getElementById('results').textContent"), /フォルダー検査結果/);
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  const folderImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-folder-progress.png"), Buffer.from(folderImage.data, "base64"));
  await evaluate("document.getElementById('tab-scan').click(); document.getElementById('folder-stop').click()");
  await until("document.getElementById('folder-status').textContent.includes('中止') && document.getElementById('folder-stop').disabled");
  assert.match(await evaluate("document.getElementById('folder-status').textContent"), /25 \/ 100/);
  await evaluate("testState.folderJob.status = 'interrupted'; document.getElementById('health').click()");
  await until("document.getElementById('folder-status').textContent.includes('中断')");
  assert.equal(await evaluate("document.getElementById('folder-resume').hidden"), false);
  await evaluate("document.getElementById('folder-resume').click()");
  await until("document.getElementById('folder-status').textContent.includes('対象メールを確認中')");
  assert.equal(await evaluate("document.getElementById('folder-delete').disabled"), true);
  assert.equal(await evaluate("testCalls.filter(call => call.type === 'folderResume').length"), 1);
  await evaluate("testState.folderJob.status = 'stopped'; document.getElementById('health').click()");
  await until("!document.getElementById('folder-delete').disabled");
  await evaluate("document.getElementById('folder-delete').click()");
  await until("document.getElementById('folder-delete-dialog').open");
  assert.equal(await evaluate("document.activeElement.id"), "folder-delete-cancel");
  assert.match(await evaluate("document.getElementById('folder-delete-warning').textContent"), /メール本体.*削除しません/);
  await evaluate("document.getElementById('folder-delete-cancel').click()");
  await until("!document.getElementById('folder-delete-dialog').open");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'folderDelete')"), false);
  await evaluate("document.getElementById('folder-delete').click()");
  await until("document.getElementById('folder-delete-dialog').open");
  await evaluate("document.getElementById('folder-delete-confirm').click()");
  await until("document.getElementById('folder-progress').hidden");
  assert.equal(await evaluate("document.getElementById('folder-only').checked"), false);
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length > 0"), true);
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await evaluate("document.getElementById('tab-setup').click()");
  assert.match(await evaluate("document.getElementById('installer-command').textContent"), /python3 -I.*0.19.2.*install/);
  assert.equal(await evaluate("document.getElementById('installer-download').tagName"), "BUTTON");
  const downloads = path.join(profile, "downloads");
  await mkdir(downloads, { recursive: true });
  await cdp("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await evaluate("permissionGranted = false; document.getElementById('installer-download').click()");
  await dismissMessage();
  await until("document.querySelector('#panel-setup .operation-error').textContent.includes('許可されなかった') && !document.getElementById('installer-download').disabled");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'saveDownload')"), false);
  await evaluate("permissionGranted = true; failSave = true; document.getElementById('installer-download').click()");
  await dismissMessage();
  await until("document.querySelector('#panel-setup .operation-error').textContent.includes('保存できません') && !document.getElementById('installer-download').disabled");
  await evaluate("failSave = false; document.getElementById('installer-download').click()");
  await until("document.getElementById('installation-report').textContent.includes('保存先：') && !document.getElementById('installer-download').disabled");
  assert.equal(await evaluate("testCalls.filter(call => call.type === 'permission').some(call => call.permissions.includes('downloads'))"), true);
  assert.equal(await evaluate("testCalls.find(call => call.type === 'saveDownload').saveAs"), true);

  let downloaded;
  for (let attempt = 0; attempt < 100; attempt++) {
    downloaded = await readFile(path.join(downloads, "clam-mail-check-installer-0.19.2.pyz")).catch(() => null);
    if (downloaded) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.deepEqual(downloaded, installer);
  await evaluate("document.getElementById('installation-title').scrollIntoView()");
  const installationImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-installation.png"), Buffer.from(installationImage.data, "base64"));

  assert.equal(await evaluate("document.getElementById('helper-task').classList.contains('needs-action')"), false);
  assert.equal(await evaluate("document.getElementById('helper-update').hidden"), true);
  assert.match(await evaluate("document.getElementById('helper-action-hint').textContent"), /不要/);
  await evaluate("testState.installation.healthy = false; document.getElementById('helper-check').click()");
  await until("!document.getElementById('helper-update').hidden && !document.getElementById('helper-update').disabled");
  assert.equal(await evaluate("document.getElementById('helper-update').textContent"), "補助プログラムを修復");
  await evaluate("document.getElementById('installation-title').scrollIntoView({block:'start'})");
  const taskImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-setup-action.png"), Buffer.from(taskImage.data, "base64"));
  assert.equal(await evaluate("document.getElementById('helper-task').classList.contains('needs-action')"), true);
  assert.equal(await evaluate("document.getElementById('helper-install-steps').open"), false);
  assert.equal(await evaluate("document.getElementById('helper-task').compareDocumentPosition(document.getElementById('connection-title')) & Node.DOCUMENT_POSITION_FOLLOWING"), 4);
  await evaluate("document.getElementById('helper-update').click()");
  await until("document.getElementById('helper-dialog').open");
  assert.equal(await evaluate("document.getElementById('helper-dialog-title').textContent"), "補助プログラムを修復");
  assert.equal(await evaluate("document.getElementById('helper-ack').closest('label').hidden"), true);
  assert.equal(await evaluate("document.getElementById('helper-confirm').disabled"), false);
  assert.equal(await evaluate("document.getElementById('helper-confirm').textContent"), "補助プログラムを修復");
  assert.equal(await evaluate("document.activeElement.id"), "helper-cancel");
  await evaluate("document.getElementById('helper-cancel').click()");
  await until("!document.getElementById('helper-update').disabled");
  await evaluate("testState.installation.version = '0.9.2'; testState.installation.healthy = true; document.getElementById('helper-check').click()");
  await until("document.getElementById('helper-update').textContent.includes('更新') && !document.getElementById('helper-update').disabled");
  await evaluate("document.getElementById('tab-scan').click()");
  assert.equal(await evaluate("document.getElementById('setup-dot').hidden"), false);
  assert.equal(await evaluate("document.getElementById('tab-setup').textContent"), "セットアップ");
  assert.match(await evaluate("document.getElementById('tab-setup').getAttribute('aria-label')"), /更新/);
  await evaluate("document.getElementById('tab-setup').click()");
  await evaluate("document.getElementById('helper-update').click()");
  await until("document.getElementById('helper-dialog').open");
  assert.equal(await evaluate("testCalls.find(call => call.type === 'helperPlan' && call.operation === 'repair').package.length > 0"), true);
  await evaluate("document.getElementById('helper-cancel').click()");
  await until("!document.getElementById('helper-update').disabled");
  await evaluate("document.getElementById('helper-update').click()");
  await until("document.getElementById('helper-dialog').open");
  assert.equal(await evaluate("document.getElementById('helper-ack').closest('label').hidden"), true);
  assert.equal(await evaluate("document.getElementById('helper-confirm').textContent"), "補助プログラムを更新");
  assert.equal(await evaluate("document.activeElement.id"), "helper-cancel");
  const helperDialogImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(path.join(output, "ui-helper-update-dialog.png"), Buffer.from(helperDialogImage.data, "base64"));
  await evaluate("document.getElementById('helper-confirm').click()");
  await until("document.getElementById('action-status').textContent.includes('更新しました') && document.getElementById('helper-update').hidden");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'uninstallSelf')"), false);

  await evaluate("document.getElementById('tab-uninstall').click()");
  assert.equal(await evaluate("document.getElementById('uninstall-steps').hidden"), true);
  await evaluate("document.getElementById('uninstall-start').click()");
  await until("!document.getElementById('uninstall-steps').hidden && !document.getElementById('helper-uninstall').disabled");
  await evaluate("customSaveName = 'saved installer.pyz'; document.getElementById('uninstall-download').click()");
  await until("document.getElementById('uninstall-report').textContent.includes('保存先：') && !document.getElementById('uninstall-download').disabled");
  assert.match(await evaluate("document.getElementById('uninstall-report').textContent"), /synthetic.*saved installer.pyz/);
  assert.equal(await evaluate("document.getElementById('uninstaller-command').textContent"), "python3 -I './saved installer.pyz' uninstall --language ja");

  await evaluate("document.getElementById('helper-uninstall').click()");
  await until("document.getElementById('helper-dialog').open");
  assert.equal(await evaluate("document.activeElement.id"), "helper-cancel");
  assert.equal(await evaluate("document.getElementById('helper-confirm').disabled"), true);
  assert.equal(await evaluate("document.getElementById('helper-ack').closest('label').hidden"), false);
  await evaluate("document.getElementById('helper-cancel').click()");
  await until("testCalls.some(call => call.type === 'helperCancel') && !document.getElementById('helper-uninstall').disabled");
  assert.equal(await evaluate("testCalls.filter(call => call.type === 'helperApply').length"), 1);
  await evaluate("document.getElementById('helper-uninstall').click()");
  await until("document.getElementById('helper-dialog').open");
  await evaluate("document.getElementById('helper-ack').click(); document.getElementById('helper-confirm').click()");
  await until("testCalls.some(call => call.type === 'uninstallSelf') && !document.getElementById('remove-extension').hidden && !document.getElementById('remove-extension').disabled");
  assert.equal(await evaluate("testCalls.find(call => call.type === 'uninstallSelf').showConfirmDialog"), true);
  assert.match(await evaluate("document.getElementById('uninstall-report').textContent"), /完了していません/);
  await evaluate("cancelUninstall = false; document.getElementById('remove-extension').click()");
  await until("testCalls.filter(call => call.type === 'uninstallSelf').length === 2 && !document.getElementById('remove-extension').disabled");
  await evaluate("testState.installation = { state: 'legacy' }; testState.helperRemoved = false; document.getElementById('uninstall-start').click()");
  await until("document.getElementById('installation-status').textContent.includes('未対応') && !document.getElementById('uninstall-start').disabled");
  assert.equal(await evaluate("document.getElementById('helper-uninstall').hidden"), true);
  assert.equal(await evaluate("document.getElementById('cli-uninstall-guide').hidden"), false);
  await evaluate("document.getElementById('manual-uninstall-ack').click(); document.getElementById('finish-manual-uninstall').click()");
  await until("testCalls.some(call => call.type === 'helperMarkRemoved' && call.acknowledged === true) && testCalls.filter(call => call.type === 'uninstallSelf').length === 3");
  await evaluate("sessionStorage.setItem('fixture-installation', 'unavailable')");
  await call("Page.reload");
  await until("!document.getElementById('panel-setup').hidden && document.getElementById('installation-status').textContent.includes('接続できません')");
  assert.equal(await evaluate("testCalls.some(call => call.type === 'helperApply' || call.type === 'helperMarkRemoved' || call.type === 'uninstallSelf')"), false);
  assert.equal(await evaluate("document.getElementById('helper-install-steps').open && document.getElementById('helper-task').classList.contains('needs-action')"), true);
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await evaluate("sessionStorage.setItem('fixture-language', 'en-US'); sessionStorage.removeItem('fixture-installation')");
  await call("Page.reload");
  await until("document.documentElement.lang === 'en-US' && document.querySelector('#tab-setup').textContent === 'Setup' && document.querySelector('#results tr')");
  assert.equal(await evaluate("document.title"), "ClamAV Mail Check");
  assert.match(await evaluate("document.getElementById('delete-selected').textContent"), /Delete permanently/);
  assert.match(await evaluate("document.getElementById('delete-warning').textContent"), /cannot be undone.*IMAP/);
  assert.equal(await evaluate("document.getElementById('search').placeholder"), "Sender, subject, detection name, etc.");
  assert.equal(await evaluate("document.getElementById('folder-bar').getAttribute('aria-label')"), "Processed messages in the folder scan");
  assert.match(await evaluate("document.getElementById('uninstaller-command').textContent"), /--language en-US$/);
  // Existing saved Japanese details and actual sender/subject text are preserved.
  assert.match(await evaluate("document.getElementById('results').textContent"), /脅威候補を検出しました/);
  await evaluate("document.getElementById('tab-help').click()");
  assert.match(await evaluate("document.getElementById('panel-help').textContent"), /Encrypted messages are not decrypted/);
  await evaluate("testState.installation.version = '0.9.5'; document.getElementById('helper-check').click()");
  await until("document.getElementById('helper-update').textContent === 'Update helper' && !document.getElementById('helper-update').disabled");
  assert.equal(await evaluate("document.getElementById('setup-dot').hidden"), false);
  assert.match(await evaluate("document.getElementById('tab-setup').getAttribute('aria-label')"), /helper update/);
  await evaluate("document.getElementById('tab-setup').click(); document.getElementById('helper-update').click()");
  await until("document.getElementById('helper-dialog').open");
  assert.match(await evaluate("document.getElementById('helper-dialog-detail').textContent"), /Messages, settings, and scan history will be kept/);
  assert.equal(await evaluate("document.getElementById('helper-confirm').disabled"), false);
  assert.equal(await evaluate("document.getElementById('helper-ack').closest('label').hidden"), true);
  assert.equal(await evaluate("document.getElementById('helper-confirm').textContent"), "Update helper");
  assert.equal(await evaluate("document.activeElement.id"), "helper-cancel");
  await evaluate("document.getElementById('helper-cancel').click()");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate("document.getElementById('tab-scan').click(); window.scrollTo(0, 0)");
  await new Promise(resolve => setTimeout(resolve, 100));
  const englishDesktop = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-en-desktop.png"), Buffer.from(englishDesktop.data, "base64"));
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate("document.getElementById('tab-setup').click(); window.scrollTo(0, 0)");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  const englishMobile = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-en-mobile.png"), Buffer.from(englishMobile.data, "base64"));
  await evaluate("document.getElementById('tab-settings').click()");
  assert.equal(await evaluate("document.getElementById('automatic-status')"), null);
  assert.match(await evaluate("document.getElementById('settings-form').textContent"), /Accounts to scan new messages automatically/);
  await evaluate("document.querySelector('#accounts input').click();document.getElementById('settings-save').click()");
  await until("testState.settings.enabled && !document.getElementById('notifications').disabled");
  await evaluate("window.scrollTo(0, 0)");
  const englishAccounts = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  await writeFile(path.join(output, "ui-en-accounts.png"), Buffer.from(englishAccounts.data, "base64"));
  assert.equal(await evaluate("document.querySelectorAll('#panel-settings fieldset:not([hidden])').length"), 4);
  assert.equal(await evaluate("document.getElementById('panel-settings').contains(document.getElementById('forget-selected'))"), false);
  await evaluate("testState.records.push({ ...makeRecord('excluded-ui', 'queued'), source: 'automatic', attempts: 0, sha256: null }); document.querySelector('#accounts input').click();document.getElementById('settings-save').click()");
  await until("testState.records.some(record => record.key === 'excluded-ui' && record.unscannedReason === 'automaticExcluded') && !document.getElementById('notifications').disabled");
  await evaluate("document.getElementById('tab-results').click()");
  await change("filter", "automatic-excluded");
  await until("document.querySelectorAll('#results tr').length === 1 && document.getElementById('results').textContent.includes('Not scanned because')");
  assert.match(await evaluate("document.getElementById('results').textContent"), /Unscanned: removed from automatic scanning/);
  await evaluate("document.getElementById('select-page').click()");
  assert.equal(await evaluate("document.getElementById('retry-selected').disabled"), false);
  assert.equal(await evaluate("document.getElementById('delete-selected').disabled"), false);
  await evaluate("document.getElementById('bulk-action').value='forget-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  await evaluate("document.getElementById('delete-ack').click(); document.getElementById('delete-confirm').click()");
  await until("!testState.records.some(record => record.key === 'excluded-ui') && !document.getElementById('filter').disabled");
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
  await evaluate("testState.records = Array.from({length: 1000}, (_, i) => makeRecord('large' + i, i % 10 === 0 ? 'deleted' : 'clean')); document.getElementById('reset-filters').click()");
  await until("document.getElementById('summary').textContent.includes('History: 1000')");
  await evaluate("document.getElementById('select-page').click()");
  assert.match(await evaluate("document.getElementById('select-filtered').textContent"), /1000/);
  await evaluate("document.getElementById('select-filtered').click(); document.getElementById('next-page').click()");
  assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 50);
  assert.equal(await evaluate("document.querySelectorAll('#results input:checked').length"), 50);
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /1000.*950/);
  assert.equal(await evaluate("document.getElementById('retry-selected').disabled"),false);
  await evaluate("window.scrollTo(0, 0)");
  const selectionImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(path.join(output, "ui-selection-desktop.png"), Buffer.from(selectionImage.data, "base64"));
  await evaluate("document.getElementById('bulk-action').value='forget-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  assert.equal(await evaluate("document.querySelectorAll('#delete-targets li').length"), 1000);
  assert.match(await evaluate("document.getElementById('delete-warning').textContent"), /Messages themselves will remain/);
  await evaluate("document.getElementById('delete-cancel').click()");
  await until("!document.getElementById('filter').disabled");
  assert.equal(await evaluate("testState.records.length"), 1000);
  await change("filter", "deleted");
  assert.match(await evaluate("document.getElementById('selected-count').textContent"), /Selected: 0/);
  await evaluate("document.getElementById('select-page').click(); document.getElementById('select-filtered').click()");
  assert.equal(await evaluate("document.getElementById('retry-selected').disabled"), true);
  assert.equal(await evaluate("document.getElementById('delete-selected').disabled"), true);
  assert.equal(await evaluate("document.getElementById('forget-selected').disabled"), false);
  await evaluate("document.getElementById('bulk-action').value='forget-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
  await until("document.getElementById('delete-dialog').open && !document.getElementById('delete-ack').disabled");
  await evaluate("document.getElementById('delete-ack').click(); document.getElementById('delete-confirm').click()");
  await until("testState.records.length === 900 && !document.getElementById('filter').disabled");
  await evaluate("testState.batch = { id: 'mock-progress', operation: 'delete', phase: 'execute', active: true, stopRequested: false, total: 1000, completed: 7, failed: 0 }");
  await until("!document.getElementById('batch-stop').hidden");
  await evaluate("document.getElementById('batch-stop').click()");
  await until("testCalls.some(call => call.type === 'cancelBatch' && call.id === 'mock-progress') && document.getElementById('batch-stop').hidden");
  for (const language of ["ja", "en-US"]) {
    await evaluate(`sessionStorage.setItem('fixture-language', '${language}'); sessionStorage.setItem('fixture-health', 'clamav_missing'); sessionStorage.removeItem('fixture-installation')`);
    await call("Page.reload");
    await until("document.getElementById('clamav-install-guide').open && testState.lastHealth?.code === 'clamav_missing'");
    await evaluate("document.getElementById('tab-setup').click()");
    assert.equal(await evaluate("document.getElementById('clamav-install-guide').hidden"), false);
    assert.match(await evaluate("document.getElementById('clamav-install-guide').textContent"), /sudo apt install clamav clamav-daemon clamav-freshclam/);
    assert.equal(await evaluate("document.getElementById('setup-dot').hidden"), false);
    if (language === "ja") {
      await evaluate("window.scrollTo(0, 0)");
      const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      await writeFile(path.join(output, "ui-clamav-missing.png"), Buffer.from(image.data, "base64"));
    }
    await evaluate("sessionStorage.setItem('fixture-health', 'clamav_unusable'); document.getElementById('health').click()");
    await dismissMessage();
    await until("document.getElementById('clamav-install-guide').dataset.code === 'clamav_unusable' && !document.getElementById('health').disabled");
    await evaluate("testState.installation.state = 'unavailable'; document.getElementById('health').click()");
    await dismissMessage();
    await until("document.getElementById('clamav-install-guide').dataset.code === 'helper_unavailable' && !document.getElementById('health').disabled");
    assert.match(await evaluate("document.getElementById('health-result').textContent"), language === "ja" ? /有無はまだ確認できません/ : /Cannot determine whether ClamAV/);
    await evaluate("sessionStorage.removeItem('fixture-health'); testState.installation.state = 'managed'; document.getElementById('health').click()");
    await until("document.getElementById('clamav-install-guide').hidden && !document.getElementById('health').disabled");
    assert.equal(await evaluate("document.getElementById('setup-dot').hidden"), true);
  }

  for (const language of ["ja", "en-US"]) {
    await evaluate(`sessionStorage.setItem('fixture-language', '${language}'); sessionStorage.removeItem('fixture-health'); sessionStorage.removeItem('fixture-installation')`);
    await call("Page.reload");
    await until("document.querySelectorAll('#quarantine-settings select').length === 2 && document.querySelector('#quarantine-settings select').options.length > 1");
    await evaluate("document.getElementById('tab-settings').click()");
    assert.equal(await evaluate("document.querySelector('#quarantine-settings input').checked"), false);
    await evaluate("const input = document.querySelector('#quarantine-settings select'); input.value = 'spam'; input.dispatchEvent(new Event('change', {bubbles:true}));document.getElementById('settings-save').click()");
    await until("testState.settings.quarantine?.test?.folderId === 'spam' && !document.querySelector('#quarantine-settings input').disabled");
    await evaluate("permissionGranted = false; document.querySelector('#quarantine-settings input').click();document.getElementById('settings-save').click()");
    await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
    await evaluate("document.getElementById('settings-discard').click()");
    await until("!document.querySelector('#quarantine-settings input').disabled && !document.querySelector('#quarantine-settings input').checked");
    assert.equal(await evaluate("testState.settings.quarantine.test.auto"), false);
    await evaluate("permissionGranted = true; document.querySelector('#quarantine-settings input').click();document.getElementById('settings-save').click()");
    await until("testState.settings.quarantine.test.auto === true && !document.querySelector('#quarantine-settings input').disabled");
    assert.equal(await evaluate("testCalls.some(call => call.type === 'permission' && call.permissions.includes('messagesMove'))"), true);
    if (language === "ja") {
      await evaluate("window.scrollTo(0,0)");
      const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      await writeFile(path.join(output, "ui-quarantine-settings.png"), Buffer.from(image.data, "base64"));
    }
    await evaluate("document.getElementById('tab-results').click(); document.querySelector('#results input').click(); document.getElementById('bulk-action').value='quarantine-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
    await until("document.getElementById('quarantine-dialog').open");
    assert.equal(await evaluate("document.querySelectorAll('#quarantine-targets li').length"), 1);
    assert.equal(await evaluate("document.querySelectorAll('#quarantine-targets img').length"), 0);
    await evaluate("document.getElementById('quarantine-cancel').click()");
    await until("!document.getElementById('quarantine-dialog').open && !document.getElementById('quarantine-selected').disabled");
    assert.equal(await evaluate("testCalls.some(call => call.type === 'quarantineMany')"), false);
    await evaluate("document.getElementById('bulk-action').value='quarantine-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
    await until("document.getElementById('quarantine-dialog').open");
    await evaluate("document.querySelector('#quarantine-dialog button[value=move]').click()");
    await until("document.querySelector('#results .detail').textContent.includes('" + (language === "ja" ? "隔離先へ移動済み" : "Moved to quarantine") + "')");
    assert.equal(await evaluate("testCalls.find(call => call.type === 'quarantineMany').keys.length"), 1);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);

    await evaluate("testState.records[0].locator.folder = { id: 'inbox', accountId: 'test', path: '/Inbox' }");
    await until("document.querySelector('#results .detail').textContent.includes('" + (language === "ja" ? "隔離先の外へ移動済み" : "Moved out of the quarantine folder") + "')");
    await evaluate("testState.settings.quarantine = { test: { folderId: 'gone', path: '/Gone', auto: true }, other: { folderId: 'gone-two', path: '/GoneTwo', auto: true } }; permissionGranted = false; document.getElementById('tab-settings').click()");
    await until("[...document.querySelectorAll('#quarantine-settings select')].every(input => input.value.startsWith('gone'))");
    const permissionCount = await evaluate("testCalls.filter(call => call.type === 'permission').length");
    await evaluate("document.getElementById('notifications').click();document.getElementById('settings-save').click()");
    await until("testState.settings.notifications === false && !document.getElementById('notifications').disabled");
    await evaluate("document.querySelector('#quarantine-settings input').click();document.getElementById('settings-save').click()");
    await until("testState.settings.quarantine.test.auto === false && !document.getElementById('notifications').disabled");
    await evaluate("document.querySelectorAll('#quarantine-settings input')[1].click();document.getElementById('settings-save').click()");
    await until("testState.settings.quarantine.other.auto === false && !document.getElementById('notifications').disabled");
    assert.equal(await evaluate("testCalls.filter(call => call.type === 'permission').length"), permissionCount);
  }

  for (const language of ["ja", "en-US"]) {
    await evaluate(`sessionStorage.setItem('fixture-language', '${language}'); sessionStorage.removeItem('fixture-health'); sessionStorage.removeItem('fixture-installation')`);
    await call("Page.reload");
    await until("document.querySelectorAll('#results tr').length === 50");
    await evaluate("document.getElementById('tab-results').click()");
    await change("filter", "incomplete");
    await evaluate("document.getElementById('select-page').click(); document.getElementById('bulk-action').value='review-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
    await until("document.getElementById('review-dialog').open");
    assert.equal(await evaluate("document.activeElement.id"), "review-cancel");
    assert.equal(await evaluate("document.querySelectorAll('#review-targets li').length"), 1);
    await evaluate("document.getElementById('review-cancel').click()");
    await until("!document.getElementById('review-dialog').open && !document.getElementById('review-selected').disabled");
    assert.equal(await evaluate("testCalls.some(call => call.type === 'reviewMany')"), false);
    await evaluate("document.getElementById('bulk-action').value='review-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
    await until("document.getElementById('review-dialog').open");
    assert.equal(await evaluate("document.getElementById('review-note')"), null);
    await evaluate("document.getElementById('review-confirm').click()");
    await until("testState.records.find(record => record.key === 'r3').review && document.getElementById('tab-results').textContent.includes('2')");
    assert.equal(await evaluate("testState.records.find(record=>record.key==='r3').review.note"), '');
    await evaluate("testState.records.find(record=>record.key==='r3').review.note='Known source <img src=x>'");
    await until("document.querySelector('#results .detail').textContent.includes('Known source')");
    assert.equal(await evaluate("document.querySelectorAll('#results img').length"), 0);
    await change("filter", "attention");
    assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 2);
    await change("filter", "reviewed");
    assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 1);
    assert.equal(await evaluate("document.querySelector('#results tr').dataset.attention"), "false");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#results tr')).backgroundColor"), "rgba(0, 0, 0, 0)");
    if (language === "ja") {
      await evaluate("window.scrollTo(0,0)");
      const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      await writeFile(path.join(output, "ui-reviewed-results.png"), Buffer.from(image.data, "base64"));
    }
    await evaluate("document.getElementById('select-page').click(); document.getElementById('bulk-action').value='unreview-selected';document.getElementById('bulk-action').dispatchEvent(new Event('change'));document.getElementById('bulk-execute').click()");
    await until("document.getElementById('review-dialog').open");
    assert.equal(await evaluate("document.getElementById('review-note')"), null);
    await evaluate("document.getElementById('review-confirm').click()");
    await until("!testState.records.find(record => record.key === 'r3').review && document.getElementById('tab-results').textContent.includes('3')");
    assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 0);
    await change("filter", "incomplete");
    assert.equal(await evaluate("document.querySelector('#results button').textContent"), language === "ja" ? "開く" : "Open");
    assert.equal(await evaluate("document.querySelector('#results .review-action').textContent"), language === "ja" ? "確認済み" : "Mark reviewed");
    assert.equal(await evaluate("document.querySelector('#results input').checked"), false);
    assert.equal(await evaluate("document.querySelector('#results button').getBoundingClientRect().height <= 50"), true);
    if (language === "ja") {
      await evaluate("window.scrollTo(0,0)");
      const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      await writeFile(path.join(output, "ui-individual-review.png"), Buffer.from(image.data, "base64"));
    }
    await evaluate("document.querySelector('#results .review-action').click()");
    await until("document.getElementById('review-dialog').open");
    assert.equal(await evaluate("document.querySelectorAll('#review-targets li').length"), 1);
    await evaluate("document.getElementById('review-confirm').click()");
    await until("testState.records.find(record => record.key === 'r3').review && !document.querySelector('#results .review-action').disabled");
    assert.equal(await evaluate("document.querySelector('#results .review-action').textContent"), language === "ja" ? "未確認に" : "Unreview");
    await evaluate("document.querySelector('#results .review-action').click()");
    await until("document.getElementById('review-dialog').open");
    await evaluate("document.getElementById('review-confirm').click()");
    await until("!testState.records.find(record => record.key === 'r3').review && !document.querySelector('#results .review-action').disabled");
    await change("filter", "detected");
    assert.equal(await evaluate("[...document.querySelectorAll('#results .review-action')].every(button => button.hidden)"), true);
  }

  await evaluate("sessionStorage.setItem('fixture-language', 'ja')");
  await call("Page.reload");
  await until("document.querySelectorAll('#results tr').length === 50");
  await evaluate("testState.records = testState.records.slice(0,4); testState.records[1].status = 'error'; document.getElementById('tab-results').click()");
  await until("document.querySelectorAll('#results tr').length === 4");
  for (const scheme of ["light", "dark"]) {
    await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
    assert.equal(await evaluate("document.querySelectorAll('#results tr[data-attention=true]').length"), 3);
    assert.notEqual(await evaluate("getComputedStyle(document.querySelector('#results tr')).backgroundColor"), "rgba(0, 0, 0, 0)");
    assert.equal(await evaluate("document.querySelector('#results tr[data-status=clean]').dataset.attention"), "false");
    await evaluate("document.querySelector('#results input').click()");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#results tr')).outlineStyle"), "solid");
    await evaluate("document.querySelector('#results input').click(); window.scrollTo(0,0)");
    const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    await writeFile(path.join(output, 'ui-attention-' + scheme + '.png'), Buffer.from(image.data, "base64"));
  }

  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  for (const language of ["ja", "en-US"]) {
    await evaluate(`sessionStorage.setItem('fixture-language', '${language}')`);
    await call("Page.reload");
    await until("document.querySelectorAll('#results tr').length === 50");
    await evaluate("document.getElementById('tab-settings').click()");
    assert.equal(await evaluate("document.getElementById('scan-mailMiB').value"), "25");
    for (const [id, value, key] of [["scan-phishing","display","phishing"],["scan-macros","notify","macros"],["scan-pua","display","pua"],["scan-mailMiB","50","mailMiB"],["scan-expandedMiB","200","expandedMiB"],["scan-seconds","90","seconds"]]) {
      await change(id, value);
      await evaluate("document.getElementById('settings-save').click()");
      try {
      await until("testState.settings.scanSettings?." + key + " === " + JSON.stringify(Number.isFinite(Number(value)) ? Number(value) : value) + " && !document.getElementById('" + id + "').disabled");
      } catch (error) { throw new Error(id + ": " + await evaluate("JSON.stringify({settings:testState.settings, status:document.getElementById('settings-status').textContent, action:document.getElementById('action-status').textContent, inputs:[...document.querySelectorAll('#settings-form input[type=number]')].map(input=>[input.id,input.value,input.disabled])})")); }
    }
    await change("scan-mailMiB", "101");
    assert.equal(await evaluate("document.getElementById('scan-mailMiB').value"), "101");
    assert.equal(await evaluate("testState.settings.scanSettings.mailMiB"), 50);
    await change("scan-mailMiB", "50");
    await until("!document.getElementById('scan-mailMiB').disabled");
    await change("scan-expandedMiB", "25");
    assert.equal(await evaluate("document.getElementById('scan-expandedMiB').value"), "25");
    await change("scan-expandedMiB", "200");
    await until("!document.getElementById('scan-expandedMiB').disabled");
    await evaluate("failSettings = true"); await change("scan-seconds", "100");
    await evaluate("document.getElementById('settings-save').click()");
    await until("document.getElementById('settings-status').dataset.error==='true' && !document.getElementById('settings-save').disabled");
    assert.equal(await evaluate("document.getElementById('scan-seconds').value"), "100");
    await evaluate("document.getElementById('settings-discard').click()");
    await evaluate("failSettings = false; document.getElementById('scan-mailMiB').focus(); document.getElementById('scan-mailMiB').value = '75';document.getElementById('scan-mailMiB').dispatchEvent(new Event('input',{bubbles:true}))");
    await evaluate("new Promise(resolve => setTimeout(resolve, 1200))");
    assert.equal(await evaluate("document.getElementById('scan-mailMiB').value"), "75");
    assert.equal(await evaluate("testState.settings.scanSettings.mailMiB"), 50);
    await evaluate("document.getElementById('scan-mailMiB').blur()");
    await change("scan-mailMiB", "50");
    await until("!document.getElementById('scan-mailMiB').disabled");
    await evaluate("document.getElementById('scan-expandedMiB').closest('details').open = true; window.scrollTo(0,0)");
    const image = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    await writeFile(path.join(output, 'ui-scan-settings-' + language + '.png'), Buffer.from(image.data, "base64"));
    await evaluate("testState.records[0].status = 'advisory'; testState.records[0].advisories = [{kind:'phishing',signatures:['Heuristics.Phishing.Email.SpoofedDomain']}]; testState.records[0].scanSettings = structuredClone(testState.settings.scanSettings); document.getElementById('tab-results').click()");
    await change("filter", "advisory");
    await until("document.querySelector('#results tr')?.dataset.status === 'advisory'");
    assert.equal(await evaluate("document.querySelectorAll('#results tr').length"), 1);
    assert.equal(await evaluate("document.querySelector('#results tr').dataset.attention"), "true");
    assert.match(await evaluate("document.querySelector('#results .scanPolicy').textContent"), /50.*200.*90/);
    await evaluate("document.getElementById('select-page').click()");
    assert.equal(await evaluate("document.getElementById('quarantine-selected').disabled"), true);
    assert.equal(await evaluate("document.querySelector('#results .review-action').hidden"), false);
    await evaluate("testState.overflowReport = {total:22,counts:{detected:21,clean:1},recent:[{...structuredClone(testState.records[0]),key:'overflow',status:'detected',locator:{...testState.records[0].locator,subject:'<img src=x onerror=alert(1)> synthetic'}}]}");
    await until("!document.getElementById('overflow-report').hidden && document.querySelectorAll('#overflow-recent li').length === 1");
    assert.equal(await evaluate("document.querySelectorAll('#overflow-recent img').length"), 0);
    assert.match(await evaluate("document.getElementById('overflow-summary').textContent"), /22.*21.*0/);
    const overflowImage = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    await writeFile(path.join(output, 'ui-overflow-' + language + '.png'), Buffer.from(overflowImage.data, "base64"));
    await evaluate("document.getElementById('overflow-clear').click()");
    await until("document.getElementById('overflow-report').hidden");
  }
  console.log("UI smoke: passed (Japanese/English, six tabs, help/setup/uninstall navigation, folder picker, explicit save/discard, connection history, filters, bulk actions, folder start/cancel/subfolders, progress counters, run filter, stop/interruption/resume/delete, desktop/mobile)");
  }
} finally {
  for (const waiter of pending.values()) clearTimeout(waiter.timer);
  chrome.kill();
  await new Promise(resolve => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) resolve();
    else chrome.once("exit", resolve);
  });
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
