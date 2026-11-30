import { readScannerHealth, applyScannerHealth, scannerReady } from "./scanner-health.mjs";
import { rememberResult, finishScanAttempt, scanFailed } from "./scan-history.mjs";
import { directRuntime } from "./direct-transport.mjs";
import { scanPolicy, defaultScanPolicy, advisoryNotifies } from "./scan-policy.mjs";
import { canReview, canUnreview, reviewReason, reviewStamp, reconcileReview } from "./review.mjs";
import { validateQuarantine, moveToQuarantine, inQuarantine, canQuarantine, refreshQuarantineLocation } from "./quarantine.mjs";
import { t } from "./i18n.mjs";
import { toolbarNotice } from "./installation.mjs";
import {
  MAX_BYTES, MAX_TRANSFER_BYTES, DEFAULTS, LABELS, NativeClient, accountOf, locator, sameEnvelope,
  validateSettings, messagePages, sha256, needsAttention, pausedAutomatic, normalizeAutomaticSettings
} from "./core.mjs";
import { canDelete, canForget, canRetry } from "./results.mjs";
import { FolderScan, FOLDER_STATES, realFolder, checkpointHint, refreshScanFolders } from "./folder-scan.mjs";

const api = messenger;
const DIRECT = directRuntime(api.runtime);
let directMigrationBackup = null;
const session = crypto.randomUUID();
const MAX_RECORDS = 1000;
let settings = { ...DEFAULTS };
let records = [];
let overflowPending = null, overflowReport = null;
const overflowWaiters = new Set();
function wakeOverflow() { for (const resolve of overflowWaiters) resolve(); overflowWaiters.clear(); }
function reserveHistory() {
  if (records.length < MAX_RECORDS) return true;
  const index = records.findIndex(record => ["clean", "deleted"].includes(record.status) && !deleting.has(record.key));
  if (index < 0) return false;
  records.splice(index, 1); return true;
}
async function finishOverflow(record) {
  if (overflowPending !== record) return;
  if (reserveHistory()) records.push(record);
  else {
    if (record.source === "automatic" && record.session === session && record.status === "clean") {
      // Clean overflow results have no individual history. Keep their identity
      // briefly so a second incoming/move event cannot start another scan.
      rememberRecent(recentOverflow, position({ id: record.messageId, folder: record.locator.folder }), { record });
    }
    overflowReport ||= { total: 0, counts: {}, recent: [] };
    overflowReport.total++;
    overflowReport.counts[record.status] = (overflowReport.counts[record.status] || 0) + 1;
    overflowReport.updatedAt = new Date().toISOString();
    if (needsAttention(record)) overflowReport.recent = [record, ...overflowReport.recent].slice(0, 20);
  }
  overflowPending = null;
  try { await save(); } finally { wakeOverflow(); }
}
async function queueOverflow(record) {
  while (overflowPending) await new Promise(resolve => overflowWaiters.add(resolve));
  overflowPending = record;
  try { await save(); }
  catch (error) { overflowPending = null; wakeOverflow(); throw error; }
  const done = new Promise(resolve => overflowWaiters.add(resolve));
  void drain().catch(report);
  await done;
}
let issue = "";
let running = false;
let lastMailTab;
let writes = Promise.resolve();
let mutations = Promise.resolve();
const deletionTickets = new Map();
const deleting = new Set();
const batchTickets = new Map();
let batchProgress = null, retryContext = null;
const historyTickets = new Map();
let folderRequest = null;
let lastHealth = null, lastScan = null;
let lastDefinitionUpdate = 0, nextDefinitionCheck = 0;
const definitionProblem = value => DIRECT && value?.code === "definitions_unavailable";
function setScanHealth(value) {
  lastHealth = { ...value, checkedAt: new Date().toISOString() };
  applyScannerHealth(installation, lastHealth, DIRECT);
}

async function recoverDefinitions() {
  if (Date.now() < nextDefinitionCheck) return false;
  const client = new NativeClient(api.runtime, settings.definitionSource);
  try {
    let health = await client.request("health");
    if (definitionProblem(health) && !health.updateBusy && Date.now() - lastDefinitionUpdate >= 3600000) {
      lastDefinitionUpdate = Date.now();
      setScanHealth({ ...health, detailMessages: undefined, detail: t("definitionUpdating", "ウイルス定義の更新を試みています。メールは検査待ちです。") });
      await save();
      await updateBadge();
      await client.request("refreshDefinitions", {}, 230000);
      health = await client.request("health");
    }
    if (client.definitionSource !== settings.definitionSource) return false;
    setScanHealth(health);
    await save();
    await updateBadge();
    return scannerReady(health);
  } catch (error) {
    if (!definitionProblem(lastHealth)) throw error;
    setScanHealth({ ...lastHealth, detail: error.message });
    await save();
    return false;
  } finally {
    nextDefinitionCheck = Date.now() + 30000;
    client.close();
  }
}
let resultsRequest = null, setupRequest = null;
let installation = null, helperRemoved = false, pendingMaintenance = null, maintenanceGeneration = 0;
const maintenanceActive = () => Boolean(pendingMaintenance);
function releaseMaintenance() {
  pendingMaintenance?.client.close();
  pendingMaintenance = null;
}
async function helperInfo() {
  if (maintenanceActive()) return installation;
  const generation = maintenanceGeneration;
  let client;
  try {
    client = new NativeClient(api.runtime, settings.definitionSource);
    if (DIRECT) {
      const health = await readScannerHealth(client, DIRECT);
      if (client.definitionSource !== settings.definitionSource) return installation;
      lastHealth = health;
      installation = { state: "integrated", version: api.runtime.getManifest().version,
        healthy: lastHealth.status === "ready", detail: lastHealth.detail,
        clamavCode: lastHealth.status === "ready" ? "ready" : lastHealth.code || "direct_unavailable" };
      return installation;
    }
    const info = await client.request("manageInfo");
    if (generation !== maintenanceGeneration) return installation;
    const candidate = { state: info.status === "managed" ? "managed" : "legacy",
      version: info.version || null, healthy: info.healthy, detail: info.detail || t("mail001", "連携用の更新が必要です。") };
    const health = await readScannerHealth(client, DIRECT);
    if (generation !== maintenanceGeneration) return installation;
    installation = candidate;
    lastHealth = health;
    applyScannerHealth(installation, lastHealth, DIRECT);
    if (installation.state === "managed" && helperRemoved && !maintenanceActive()) helperRemoved = false;
  } catch (error) {
    if (generation !== maintenanceGeneration) return installation;
    installation = { state: helperRemoved && installation?.state === "removed" ? "removed" : "unavailable", detail: error.message };
    lastHealth = { status: "error", code: "helper_unavailable", checkedAt: new Date().toISOString(),
      detail: t("helperClamavUnknown", "補助プログラムに接続できないため、ClamAVの有無はまだ確認できません。補助プログラムの導入・接続を確認してください。") };
  } finally { client?.close(); if (DIRECT) { await save(); await updateBadge(); } }
  await save();
  await updateBadge();
  return installation;
}

/** Check prerequisites before enumerating mail or reserving history slots. */
async function requireFolderScanner() {
  const client = new NativeClient(api.runtime, settings.definitionSource);
  try {
    const health = await readScannerHealth(client, DIRECT);
    if (client.definitionSource !== settings.definitionSource) throw new Error(t("definitionSourceMismatch", "選択したウイルス定義の参照先を確認できません。"));
    lastHealth = health;
  }
  finally { client.close(); }
  if (lastHealth.status === "ready" && !scannerReady(lastHealth)) {
    lastHealth = { ...lastHealth, status: "error", code: "protocol_incompatible",
      detail: t("mail044", "補助プログラムのバージョンが対応していません。") };
  }
  applyScannerHealth(installation, lastHealth, DIRECT);
  const unavailable = lastHealth.status !== "ready";
  const detail = lastHealth.detail;
  if (unavailable) setupRequest = crypto.randomUUID();
  await save();
  await updateBadge();
  if (unavailable) {
    const error = new Error(detail);
    error.setupRequired = true;
    throw error;
  }
  return client.definitionSource;
}

const folderScan = new FolderScan(api, {
  digestOf: async message => {
    if (message.headersOnly || message.external) return null;
    return sha256(await rawBytes(message.id));
  },
  changed: () => save(), wake: () => { void drain().catch(report); },
  finished: async job => {
    if (!settings.notifications) return;
    try {
      await api.notifications.create("folder-" + job.id, { type: "basic", iconUrl: api.runtime.getURL("icon.svg"),
        title: t("mail002", "ClamAV：フォルダー検査 ") + FOLDER_STATES[job.status],
        message: t("mail003", "処理済み$1件、検出$2件、未検査$3件、失敗$4件。結果画面を確認してください。", [job.completed, job.counts.detected, job.counts.incomplete, job.counts.error]) + (job.counts.advisory ? t("scanFolderAdvisory", " 注意情報$1件。", [job.counts.advisory]) : "") });
    } catch { issue = t("mail004", "フォルダー検査の通知を表示できません。結果画面を確認してください。"); }
  }
});

async function listFolderChoices() {
  const choices = [], seen = new Set();
  const walk = (folder, accountId, parents = []) => {
    if (!folder || choices.length >= 5000) return;
    const current = { ...folder, accountId: folder.accountId || accountId };
    const identity = current.accountId + ":" + current.path;
    if (seen.has(identity)) return;
    seen.add(identity);
    const displayNames = current.isRoot || current.path === "/" ? parents : [...parents, current.name || current.path];
    if (realFolder(current) && typeof current.id === "string") {
      choices.push({ id: current.id, accountId: current.accountId, path: current.path,
        name: current.name || current.path, specialUse: current.specialUse || [], displayNames });
    }
    for (const child of folder.subFolders || []) walk(child, accountId, displayNames);
  };
  for (const account of await api.accounts.list(true)) {
    if (!["imap", "pop3", "none"].includes(account.type)) continue;
    if (account.rootFolder) walk(account.rootFolder, account.id);
    else for (const folder of account.folders || []) walk(folder, account.id);
  }
  return { ok: true, folders: choices, limited: choices.length >= 5000 };
}

async function chooseFolder(folder) { return chooseFolders([folder]); }

async function chooseFolders(folders) {
  if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
  if (folderScan.active) throw new Error(t("mail006", "フォルダー検査は既に実行中です。"));
  const current = await Promise.all(folders.map(folder => folder?.id ? api.folders.get(folder.id, false) : folder));
  if (!current.length || current.some(folder => !realFolder(folder) || folder.accountId !== current[0].accountId)) throw new Error(t("foldersInvalid", "同じアカウントの通常のメールフォルダーを選択してください。"));
  const choices = await listFolderChoices();
  const selectedFolders = current.map(folder => ({ id: folder.id, accountId: folder.accountId, path: folder.path,
    name: folder.name || folder.path, displayNames: choices.folders.find(candidate => candidate.accountId === folder.accountId && candidate.path === folder.path)?.displayNames }));
  folderRequest = { token: crypto.randomUUID(), folder: selectedFolders[0], folders: selectedFolders };
  return folderRequest;
}

async function currentFolder() {
  const tabs = await api.mailTabs.query({});
  const tab = tabs.find(tab => tab.id === lastMailTab) || tabs.find(tab => tab.active) || tabs[0];
  if (!tab) throw new Error(t("mail008", "Thunderbirdのフォルダー一覧で対象を選択してください。"));
  const full = await api.mailTabs.get(tab.id);
  return chooseFolder(full.displayedFolder);
}

function deletable(key) {
  const record = records.find(item => item.key === key);
  if (!record || !canDelete(record)) {
    throw new Error(t("mail009", "処理が終了した未削除のメールを選択してください。"));
  }
  return record;
}

function position(message) {
  return JSON.stringify([message.id, message.folder?.accountId, message.folder?.path, message.folder?.id]);
}

const MOVE_WAIT_MS = 5000;
const recentMoves = new Map();
const recentIncoming = new Map();
const recentOverflow = new Map();
const movedWhileWaiting = new WeakSet();
let moveEvents = Promise.resolve();
class MissingScanTarget extends Error {}

function rememberRecent(cache, key, value) {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expires > now) break;
    cache.delete(key);
  }
  cache.delete(key);
  cache.set(key, { ...value, expires: now + MOVE_WAIT_MS });
  if (cache.size > MAX_RECORDS) cache.delete(cache.keys().next().value);
}

function waitingForMove(record) {
  return record.moveDeadline > Date.now() && !movedWhileWaiting.has(record);
}

function recentDestination(message) {
  const seen = new Set();
  for (;;) {
    const key = position(message);
    const move = recentMoves.get(key);
    if (!move?.destination || move.expires <= Date.now() || seen.has(key) || !sameEnvelope(message, move.original)) return message;
    seen.add(key);
    message = move.destination;
  }
}

function currentRecord(message, except) {
  const recent = recentOverflow.get(position(message));
  return [overflowPending, ...records, ...(overflowReport?.recent || []), recent?.expires > Date.now() ? recent.record : null].find(record =>
    record && record !== except && record.session === session && record.messageId === message.id &&
    record.locator.folder?.path === message.folder?.path && sameEnvelope(message, record.locator));
}

// Only redundant incoming work can be dropped. Keep completed verdicts and user-initiated work.
function discardIncoming(record) {
  if (record === overflowPending) {
    overflowPending = null;
    wakeOverflow();
  } else {
    const index = records.indexOf(record);
    if (index >= 0) records.splice(index, 1);
  }
}

async function verified(record, expectedFingerprint = null) {
  const message = await resolveRecord(record);
  if (message.external || !message.folder) throw new Error(t("mail010", "保存されているメールを特定できません。"));
  let fingerprint;
  if (record.sha256) {
    const digest = await sha256(await rawBytes(message.id));
    if (digest !== record.sha256) throw new Error(t("mail011", "対象メールが検査時と一致しません。再検査してください。"));
    fingerprint = "sha256:" + digest;
  } else {
    // Failed/oversized scans may have no scan digest. Establish a confirmation
    // snapshot without loading the entire message or invoking the scanner.
    const raw = await api.messages.getRaw(message.id, { data_format: "File", decrypt: false });
    if (!raw || !Number.isSafeInteger(raw.size) || raw.size < 0 || typeof raw.slice !== "function") {
      throw new Error(t("mail012", "削除対象のメール内容を取得できませんでした。"));
    }
    let digest = await sha256(new TextEncoder().encode("clam-mail-check-delete-v1:" + raw.size));
    for (let offset = 0; offset < raw.size; offset += 512 * 1024) {
      const chunk = new Uint8Array(await raw.slice(offset, offset + 512 * 1024).arrayBuffer());
      if (chunk.length !== Math.min(512 * 1024, raw.size - offset)) {
        throw new Error(t("mail013", "削除対象のメール内容を最後まで取得できませんでした。"));
      }
      const bytes = new Uint8Array(32 + chunk.length);
      bytes.set(digest.match(/../g).map(value => parseInt(value, 16)));
      bytes.set(chunk, 32);
      digest = await sha256(bytes);
    }
    fingerprint = "chunked-sha256-v1:" + digest;
  }
  if (expectedFingerprint && fingerprint !== expectedFingerprint) {
    throw new Error(t("mail014", "確認後にメール内容が変わりました。もう一度確認してください。"));
  }
  refreshQuarantineLocation(record, message);
  return { message, fingerprint };
}

function excludePausedAutomatic() {
  const changes = [];
  for (const record of [...records, ...(overflowPending ? [overflowPending] : [])]) {
    if (!pausedAutomatic(record, settings)) continue;
    const before = { ...record };
    record.status = "incomplete";
    record.unscannedReason = "automaticExcluded";
    record.detail = t("automaticExcludedDetail", "検査待ちの間に自動検査の対象から外れたため、検査していません。必要に応じて再検査してください。") +
      ((record.attempts || 0) > 0 && before.detail ? " " + t("automaticExcludedPrevious", "前回の説明：$1", [before.detail]) : "");
    delete record.detailMessages;
    record.nextRetry = null;
    record.updatedAt = new Date().toISOString();
    changes.push({ record, before, updatedAt: record.updatedAt });
  }
  return changes;
}

function restoreExcluded(changes) {
  for (const { record, before, updatedAt } of changes) {
    if (record.status !== "incomplete" || record.unscannedReason !== "automaticExcluded" || record.updatedAt !== updatedAt) continue;
    for (const key of Object.keys(record)) if (!Object.hasOwn(before, key)) delete record[key];
    Object.assign(record, before);
  }
}

async function quarantineRecord(record, config, automatic = false) {
  if (deleting.has(record.key)) throw new Error(t("qBusy", "このメールは処理中です。"));
  deleting.add(record.key);
  try {
    await moveToQuarantine(api, record, config, { verified, rawBytes, save, session, automatic });
    return true;
  } catch (error) {
    record.quarantine = { ...record.quarantine, status: "error", detail: error.message,
      updatedAt: new Date().toISOString() };
    await save();
    return false;
  } finally { deleting.delete(record.key); }
}

function requestedKeys(keys) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 1000 ||
      keys.some(key => typeof key !== "string") || new Set(keys).size !== keys.length) {
    throw new Error(t("mail015", "一括操作は重複のない1〜1000件を選択してください。"));
  }
  return keys;
}

function startBatch(operation, total, phase = "execute") {
  if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
  batchProgress = { id: crypto.randomUUID(), operation, phase, active: true, stopRequested: false,
    total, completed: 0, deleted: 0, failed: 0, cancelled: 0 };
  return batchProgress;
}
const yieldBatch = () => new Promise(resolve => setTimeout(resolve, 0));
function restoreRetryRecord(record) {
  const previous = record.bulkRetryBefore;
  if (!previous) return;
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(record, previous, { nextRetry: null });
}
function finishRetry(record) {
  if (!retryContext || record.bulkRetryId !== retryContext.id) return;
  retryContext.entries.delete(record.key);
  delete record.bulkRetryId; delete record.bulkRetryBefore;
  batchProgress.completed++;
  if (scanFailed(record)) batchProgress.failed++;
  if (!retryContext.entries.size) { batchProgress.active = false; retryContext = null; }
}

async function prepareBatch(keys) {
  requestedKeys(keys);
  if (batchProgress?.active) throw new Error(t("mail016", "一括削除の処理中です。"));
  if (!await api.permissions.contains({ permissions: ["messagesDelete"] })) {
    throw new Error(t("mail017", "完全削除の権限がありません。削除ボタンからもう一度操作してください。"));
  }
  const progress = startBatch("delete", keys.length, "prepare");
  try {
    const tickets = [], targets = [], positions = new Set();
    for (const key of keys) {
      if (progress.stopRequested) return { ok: true, cancelled: true, targets: [] };
      const record = deletable(key);
      if (deleting.has(key)) throw new Error(t("mail018", "削除処理中のメールがあります。"));
      const hash = record.sha256;
      const { message, fingerprint } = await verified(record);
      if (deletable(key).sha256 !== hash) throw new Error(t("mail019", "検査結果が変わりました。選び直してください。"));
      const place = position(message);
      if (positions.has(place)) throw new Error(t("mail020", "同じメールを指す履歴が含まれています。重複を外してください。"));
      positions.add(place);
      tickets.push({ key, hash, fingerprint, position: place });
      targets.push({ key, author: message.author || t("mail021", "差出人なし"), subject: message.subject || t("mail022", "件名なし"),
        accountId: message.folder.accountId, folder: message.folder.name || message.folder.path || "", folderInfo: message.folder,
        status: record.status, signatures: record.signatures || [] });
      progress.completed++;
      if (progress.completed % 25 === 0) await yieldBatch();
    }
    for (const [token, batch] of batchTickets) {
      if (batch.expires < Date.now()) batchTickets.delete(token);
    }
    if (batchTickets.size >= 10) throw new Error(t("mail023", "未完了の確認が多いため、ほかの確認画面を閉じてやり直してください。"));
    if (progress.stopRequested) return { ok: true, cancelled: true, targets: [] };
    const token = crypto.randomUUID();
    batchTickets.set(token, { tickets, expires: Date.now() + 300000 });
    return { ok: true, token, targets };
  } catch (error) {
    progress.error = true; progress.failed++;
    progress.completed = Math.min(progress.total, progress.completed + 1);
    throw error;
  } finally { progress.active = false; progress.cancelled = progress.total - progress.completed; }
}

async function executeDeletion(ticket) {
  if (deleting.has(ticket.key)) throw new Error(t("mail024", "このメールは削除処理中です。"));
  deleting.add(ticket.key);
  try {
    if (!await api.permissions.contains({ permissions: ["messagesDelete"] })) {
      throw new Error(t("mail025", "完全削除の権限がありません。"));
    }
    const record = deletable(ticket.key);
    if (record.sha256 !== ticket.hash) throw new Error(t("mail026", "検査結果が変わりました。再確認してください。"));
    const { message } = await verified(record, ticket.fingerprint);
    // Never follow a move/replacement after the user saw the confirmation.
    const current = await api.messages.get(message.id);
    if (position(current) !== ticket.position || !sameEnvelope(current, record.locator) ||
        deletable(ticket.key).sha256 !== ticket.hash) {
      throw new Error(t("mail027", "確認後にメールの場所や検査結果が変わりました。再確認してください。"));
    }
    await api.messages.delete([current.id], { deletePermanently: true, isUserAction: true });
    delete record.unscannedReason;
    record.status = "deleted";
    record.deletedAt = new Date().toISOString();
    record.updatedAt = record.deletedAt;
    record.nextRetry = null;
    delete record.detailMessages;
    record.detail = t("mail028", "ごみ箱を経由せず完全削除しました。元には戻せません。");
    try { await save(); }
    catch { issue = t("mail029", "メールの削除は完了しましたが、履歴を保存できませんでした。"); }
    await updateBadge().catch(report);
    return { ok: true };
  } finally { deleting.delete(ticket.key); }
}

function report(error) {
  issue = error instanceof Error ? error.message : String(error);
  void updateBadge();
}

function save() {
  // Take a snapshot now, then serialize storage writes so an older snapshot
  // cannot overwrite a later scan result.
  const value = JSON.parse(JSON.stringify({ directMigrationBackup, settings, records, overflowPending, overflowReport, issue, lastHealth, lastDefinitionUpdate, lastScan, helperRemoved, installation, folderJob: folderScan.snapshot(), folderCheckpoint: folderScan.checkpointState() }));
  writes = writes.catch(() => {}).then(() => api.storage.local.set(value));
  void updateBadge().catch(() => {});
  return writes;
}

function toolbarState() {
  return toolbarNotice(installation, api.runtime.getManifest().version, issue, records.filter(needsAttention).length + (overflowReport?.recent || []).filter(needsAttention).length);
}
async function updateBadge() {
  const notice = toolbarState();
  await api.browserAction.setIcon({ path: notice.dot ? `icon-${notice.dot}.svg` : "icon.svg" });
  await api.browserAction.setBadgeText({ text: notice.text });
  await api.browserAction.setBadgeBackgroundColor({ color: notice.color });
  await api.browserAction.setTitle({ title: notice.title });
}

async function notify(record) {
  if (!settings.notifications || !needsAttention(record)) return;
  // A transient failure is actionable only after its scheduled retry fails.
  if (scanFailed(record) && record.nextRetry) return;
  if (record.status === "advisory" && !advisoryNotifies(record)) return;
  // Subjects/senders are deliberately omitted from lock-screen notifications.
  try {
    await api.notifications.create(record.key, {
      type: "basic", iconUrl: api.runtime.getURL("icon.svg"),
      title: t("mail211", "ClamAV メール検査：") + LABELS[record.lastAttempt?.status || record.status],
      message: t("mail030", "Thunderbirdの検査結果画面で対象メールを確認してください。")
    });
  } catch { issue = t("mail031", "デスクトップ通知を表示できません。結果画面を確認してください。"); }
}

async function openDashboard() {
  const url = api.runtime.getURL("dashboard.html");
  const tabs = await api.tabs.query({});
  const existing = tabs.find(tab => tab.url === url);
  if (existing) {
    await api.tabs.update(existing.id, { active: true });
    await api.windows.update(existing.windowId, { focused: true });
  } else {
    await api.tabs.create({ url });
  }
}

async function rawBytes(messageId, maxBytes = MAX_TRANSFER_BYTES) {
  // Never request decryption: this version must not prompt for keys or store
  // decrypted mail. Encrypted MIME is explicitly marked incomplete by the host.
  const raw = await api.messages.getRaw(messageId, { data_format: "File", decrypt: false });
  if (!raw || typeof raw.arrayBuffer !== "function") {
    throw new Error(t("mail032", "メールデータをFile形式で取得できませんでした。"));
  }
  if (!raw.size || raw.size > maxBytes) {
    const error = new Error(maxBytes === MAX_BYTES ? t("mail033", "メールが空か、検査上限の25MiBを超えています。") : t("scanSizeExceeded", "メールが空か、検査上限の$1MiBを超えています。", [maxBytes / 1024 / 1024]));
    error.incomplete = true;
    throw error;
  }
  return new Uint8Array(await raw.arrayBuffer());
}

async function resolveRecord(record, waitForMove = false) {
  // A persisted Thunderbird numeric ID must never be reused after restart.
  const initialLocator = record.locator;
  if (record.session === session && Number.isInteger(record.messageId)) {
    try {
      const message = await api.messages.get(record.messageId);
      if (sameEnvelope(message, record.locator)) {
        if (waitForMove && record.locator === initialLocator && position(message) !== position({ id: record.messageId, folder: initialLocator.folder })) {
          refreshQuarantineLocation(record, message);
        }
        return message;
      }
    } catch { /* Moved/deleted messages are resolved below. */ }
    if (waitForMove) throw new MissingScanTarget();
  }
  if (record.moveConflict) throw new Error(t("incomingAmbiguous", "対象メールの候補が複数あります。選択して再検査してください。"));
  if (!record.locator.headerMessageId) {
    throw new Error(t("mail034", "対象を再特定できません。Thunderbirdで選択して再検査してください。"));
  }
  const candidates = [];
  const incoming = record.source === "automatic" && record.status === "scanning" && !record.sha256 && !record.lastResult;
  let localAccounts;
  const first = await api.messages.query({ headerMessageId: record.locator.headerMessageId });
  for await (const message of messagePages(api.messages, first)) {
    if (sameEnvelope(message, record.locator)) candidates.push(message);
    else if (incoming && !message.external && realFolder(message.folder) &&
        sameEnvelope(message, { ...record.locator, accountId: accountOf(message) })) {
      localAccounts ??= new Set((await api.accounts.list(false)).filter(account => account.type === "none").map(account => account.id));
      if (localAccounts.has(accountOf(message))) candidates.push(message);
    }
    if (candidates.length > 20) throw new Error(t("mail035", "同じ識別情報のメールが多いため、対象を特定できません。"));
  }
  const matches = [];
  for (const candidate of candidates) {
    if (!record.sha256 || await sha256(await rawBytes(candidate.id)) === record.sha256) {
      matches.push(candidate);
    }
  }
  if (record.locator !== initialLocator && record.source === "automatic" && record.status === "scanning") {
    // A verified move won the race with the paginated fallback query.
    throw new MissingScanTarget();
  }
  if (matches.length !== 1) {
    if (record.moveDeadline) throw new Error(matches.length ?
      t("incomingAmbiguous", "対象メールの候補が複数あります。選択して再検査してください。") :
      t("incomingMissing", "振り分け先でも対象メールが見つかりません。"));
    throw new Error(t("mail036", "対象メールが存在しないか、複数候補があり特定できません。選択して再検査してください。"));
  }
  if (incoming) record.receivedAccountId ??= initialLocator.accountId;
  record.messageId = matches[0].id;
  record.session = session;
  record.locator = locator(matches[0]);
  return matches[0];
}

function enqueue(first, source, receivedFolder) {
  const work = async () => {
    for await (const received of messagePages(api.messages, first)) {
      let message = received;
      let receivedAccountId = accountOf(received);
      if (source === "manual" && helperRemoved) throw new Error(t("mail037", "補助プログラムの導入を確認してから検査してください。"));
      if (message.external || !message.folder) continue;
      if (source === "automatic") {
        await moveEvents;
        if (!settings.accountIds.includes(receivedAccountId)) {
          if (!settings.enabled || !(await api.accounts.list(false)).some(account =>
            account.id === receivedAccountId && account.type === "none")) continue;
          receivedAccountId = receivedFolder?.accountId;
          if (!settings.accountIds.includes(receivedAccountId)) {
            const origins = new Set();
            for (const move of recentMoves.values()) {
              if (move.expires > Date.now() && move.destination && position(move.destination) === position(received) &&
                  sameEnvelope(received, locator(move.destination))) origins.add(move.original.accountId);
            }
            receivedAccountId = origins.size === 1 ? [...origins][0] : null;
            if (!settings.accountIds.includes(receivedAccountId)) {
              if (settings.enabled) rememberRecent(recentIncoming, position(received), { locator: locator(received) });
              continue;
            }
          }
        }
        message = recentDestination(received);
        if (await inQuarantine(message, settings, [...records, ...(overflowReport?.recent || []), ...(overflowPending ? [overflowPending] : [])], { session, digestOf: async message => sha256(await rawBytes(message.id)) })) continue;
        message = recentDestination(received);
        if (currentRecord(message)) continue;
      }
      if (source === "automatic" && (!settings.enabled ||
          !settings.accountIds.includes(receivedAccountId))) continue;
      if (source === "automatic" && (overflowReport?.recent || []).some(record => record.session === session && record.messageId === message.id)) continue;
      const existing = records.find(record => record.session === session && record.messageId === message.id);
      if (existing && (deleting.has(existing.key) || existing.status === "deleted")) continue;
      if (existing && ["queued", "scanning"].includes(existing.status)) continue;
      if (existing && source === "automatic") continue;
      // History retention is independent from incoming inspection. A single
      // persisted overflow work item provides backpressure without dropping mail.
      const keep = Boolean(existing) || reserveHistory();
      const record = existing || { key: crypto.randomUUID(), createdAt: new Date().toISOString() };
      rememberResult(record);
      delete record.moveConflict;
      delete record.moveDeadline;
      const move = recentMoves.get(position(message));
      if (source === "automatic" && move && !move.destination && move.expires > Date.now() && sameEnvelope(message, move.original)) record.moveConflict = true;
      Object.assign(record, {
        messageId: message.id, session, locator: locator(message), source,
        receivedAccountId: source === "automatic" ? receivedAccountId : null,
        quarantineIntent: source === "automatic" && settings.quarantine?.[accountOf(message)]?.auto ? {
          folderId: settings.quarantine[accountOf(message)].folderId, path: settings.quarantine[accountOf(message)].path,
          activation: settings.quarantine[accountOf(message)].activation
        } : null,
        unscannedReason: null, status: "queued", detail: t("mail038", "検査を待っています。"), signatures: [],
        sha256: null, engine: null, attempts: 0, nextRetry: null, folderJobId: null, updatedAt: new Date().toISOString()
      });
      if (!existing) {
        if (keep) records.push(record);
        else await queueOverflow(record);
      }
    }
    await save();
    await updateBadge();
    void drain().catch(report);
  };
  mutations = mutations.catch(() => {}).then(work);
  return mutations;
}

async function drain() {
  if (running || maintenanceActive() || helperRemoved || batchProgress?.active && ["quarantine", "review"].includes(batchProgress.operation)) return;
  running = true;
  let client, engine, configurable = false;
  try {
    while (true) {
      if (definitionProblem(lastHealth) && !await recoverDefinitions()) break;
      if (overflowPending && !["queued", "scanning"].includes(overflowPending.status)) {
        await notify(overflowPending);
        await finishOverflow(overflowPending);
      }
      // Folder work is fed one at a time, after fresh mail and manual work.
      let record = records.find(item => item.status === "queued" && !waitingForMove(item) && item.source === "automatic" &&
        settings.enabled && settings.accountIds.includes(item.receivedAccountId || item.locator.accountId)) ||
        records.find(item => item.status === "queued" && item.source === "manual") ||
        (overflowPending?.status === "queued" && !waitingForMove(overflowPending) && (overflowPending.source === "manual" || settings.enabled && settings.accountIds.includes(overflowPending.receivedAccountId || overflowPending.locator.accountId)) ? overflowPending : null);
      let folderTarget;
      if (!record && folderScan.available()) {
        if (records.length >= MAX_RECORDS) {
          const index = records.findIndex(item => ["clean", "deleted"].includes(item.status));
          if (index === -1) {
            await folderScan.finish("blocked", t("mail040", "検出・未検査・失敗などの履歴で上限1000件に達したため停止しました。履歴を確認・整理し、改めて開始してください。"));
            continue;
          }
          records.splice(index, 1);
        }
        const message = folderScan.take();
        if (message) {
          folderTarget = message;
          record = { key: crypto.randomUUID(), createdAt: new Date().toISOString(),
            messageId: message.id, session, locator: locator(message), source: "folder",
            status: "queued", detail: t("mail041", "フォルダー検査を待っています。"), signatures: [],
            sha256: null, engine: null, attempts: 0, nextRetry: null, folderJobId: folderScan.job.id,
            updatedAt: new Date().toISOString() };
          records.push(record);
        }
      }
      if (!record) break;
      const fromFolder = record.source === "folder";
      const previousDigest = record.sha256;
      const policy = scanPolicy(settings.scanSettings);
      record.scanSettings = policy;
      record.advisories = [];
      delete record.lastAttempt;
      const previousReview = record.review || record.reviewBeforeScan;
      if (previousReview) record.reviewBeforeScan = previousReview;
      delete record.review;
      record.signatures = [];
      delete record.unscannedReason;
      record.status = "scanning";
      delete record.detailMessages;
      record.detail = t("mail042", "メールを取得して検査しています。");
      record.attempts++;
      record.updatedAt = new Date().toISOString();
      await save();
      let currentDigest = null;
      const incoming = record.source === "automatic" && !record.lastResult && !record.sha256;
      movedWhileWaiting.delete(record);
      const waitForMove = incoming && record.attempts === 1 && (!record.moveDeadline || record.moveDeadline > Date.now());
      const startPosition = position({ id: record.messageId, folder: record.locator.folder });
      try {
        const message = await resolveRecord(record, waitForMove);
        if (incoming && currentRecord(message, record)) {
          discardIncoming(record);
          await save();
          continue;
        }
        if (message.headersOnly) {
          throw new Error(t("mail043", "ヘッダーのみ取得されたメールです。本文をダウンロードして再検査してください。"));
        }
        let bytes;
        try {
          bytes = await rawBytes(message.id, policy.mailMiB * 1024 * 1024);
        } catch (error) {
          if (waitForMove && !error.incomplete) {
            const current = await api.messages.get(message.id).catch(() => null);
            if (!current || position(current) !== position(message)) throw new MissingScanTarget();
          }
          throw error;
        }
        record.sha256 = await sha256(bytes);
        currentDigest = record.sha256;
        // A move event may have redirected this record while the original raw
        // bytes were being fetched. Never overwrite the new locator with stale
        // headers, or attach that verdict to different destination contents.
        let current = message;
        for (let attempt = 0; position(current) !== position({ id: record.messageId, folder: record.locator.folder }); attempt++) {
          if (attempt >= 3) throw new Error(t("mail036", "対象メールが存在しないか、複数候補があり特定できません。選択して再検査してください。"));
          current = await api.messages.get(record.messageId);
          if (!sameEnvelope(current, record.locator) || await sha256(await rawBytes(current.id, policy.mailMiB * 1024 * 1024)) !== currentDigest) {
            throw new Error(t("mail036", "対象メールが存在しないか、複数候補があり特定できません。選択して再検査してください。"));
          }
        }
        if (incoming && currentRecord(current, record)) {
          discardIncoming(record);
          await save();
          continue;
        }
        if (incoming && !settings.accountIds.includes(record.receivedAccountId || accountOf(current))) {
          record.status = "queued";
          excludePausedAutomatic();
          await save();
          continue;
        }
        refreshQuarantineLocation(record, current);
        if (!client || client.closed || client.definitionSource !== settings.definitionSource) {
          client?.close();
          client = new NativeClient(api.runtime, settings.definitionSource);
          const health = await client.request("health");
          if (!scannerReady(health)) {
            client.close();
            throw Object.assign(new Error(health.detail || t("mail044", "補助プログラムのバージョンが対応していません。")), { health });
          }
          engine = health.engine;
          configurable = health.scanSettingsVersion === 1;
        }
        record.engine = engine;
        if (!configurable && !defaultScanPolicy(policy)) throw new Error(t("scanHelperUpdate", "この検査設定には補助プログラムの更新が必要です。セットアップから更新してください。"));
        const result = await client.scan(bytes, record.sha256, configurable ? policy : undefined);
        if (definitionProblem(result)) throw Object.assign(new Error(result.detail), { health: result });
        record.status = result.status;
        record.engine = result.engine || engine;
        delete record.detailMessages;
        record.detail = result.detail;
        if (result.detailMessages) record.detailMessages = result.detailMessages;
        record.signatures = result.signatures || [];
        record.advisories = result.advisories || [];
        if (result.status !== "error") lastScan = { checkedAt: new Date().toISOString(),
          engine: record.engine, status: result.status };
        record.nextRetry = null;
      } catch (error) {
        if (definitionProblem(error.health)) {
          client?.close();
          setScanHealth(error.health);
          record.status = "queued";
          record.attempts--;
          record.sha256 = previousDigest;
          record.detail = t("definitionWaiting", "ウイルス定義の更新待ちです。更新後に自動で検査します。");
          if (folderTarget) {
            records.splice(records.indexOf(record), 1);
            await folderScan.defer(folderTarget);
          }
          await save();
          await updateBadge();
          continue;
        }
        if (incoming && currentRecord({ ...record.locator, id: record.messageId }, record) && !currentDigest) {
          discardIncoming(record);
          await save();
          continue;
        }
        if (error instanceof MissingScanTarget) {
          record.status = "queued";
          record.attempts--;
          if (!record.moveDeadline) {
            record.moveDeadline = Date.now() + MOVE_WAIT_MS;
            setTimeout(() => { void drain().catch(report); }, MOVE_WAIT_MS);
          }
          record.detail = t("waitingForMove", "振り分け先を確認しています。");
          if (position({ id: record.messageId, folder: record.locator.folder }) !== startPosition) movedWhileWaiting.add(record);
          excludePausedAutomatic();
          await save();
          continue;
        }
        record.sha256 = currentDigest;
        record.status = error.incomplete ? "incomplete" : "error";
        delete record.detailMessages;
        record.detail = error.message || t("mail045", "検査に失敗しました。");
      }
      delete record.moveDeadline;
      finishScanAttempt(record, currentDigest);
      let reviewFingerprint = record.sha256 ? "sha256:" + record.sha256 : null;
      if (previousReview?.fingerprint && !record.sha256 && record.status === "incomplete") {
        try { reviewFingerprint = (await verified(record)).fingerprint; } catch { /* Unverifiable contents require review again. */ }
      }
      reconcileReview(record, previousReview, reviewFingerprint);
      const quarantineConfig = settings.quarantine?.[record.locator.accountId];
      if (record.status === "detected" && !record.lastAttempt && record.source === "automatic" && quarantineConfig?.auto && record.quarantineIntent &&
          record.quarantineIntent.folderId === quarantineConfig.folderId && record.quarantineIntent.path === quarantineConfig.path &&
          record.quarantineIntent.activation === quarantineConfig.activation) {
        await quarantineRecord(record, settings.quarantine[record.locator.accountId], true);
      }
      record.updatedAt = new Date().toISOString();
      // Two automatic attempts total; no endless retry loop on bad mail/host.
      if (!fromFolder && record !== overflowPending && !record.bulkRetryId && scanFailed(record) && record.attempts < 2) {
        record.nextRetry = Date.now() + 60000;
      }
      finishRetry(record);
      if (fromFolder) {
        const flag = record.status === "detected" ? "notifiedDetection" :
          record.status === "advisory" ? (advisoryNotifies(record) ? "notifiedAdvisory" : null) : needsAttention(record) ? "notifiedProblem" : null;
        if (flag && !folderScan.job[flag]) {
          folderScan.job[flag] = true;
          void notify(record);
        }
        await folderScan.complete(record.status, record.sha256 ? {
          hint: await checkpointHint(record.locator), digest: record.sha256
        } : null);
      }
      await save();
      if (!fromFolder) await notify(record);
      if (record === overflowPending) await finishOverflow(record);
      await updateBadge();
    }
  } catch (error) {
    if (retryContext) {
      for (const record of records) {
        if (record.bulkRetryId !== retryContext.id) continue;
        if (record.status === "queued") restoreRetryRecord(record);
        else { delete record.bulkRetryId; delete record.bulkRetryBefore; }
      }
      batchProgress.active = false; batchProgress.error = true; retryContext = null;
    }
    if (overflowPending && overflowPending.status === "scanning") {
      const interrupted = overflowPending;
      interrupted.status = "error"; interrupted.nextRetry = null;
      interrupted.detail = t("overflowFailure", "保存枠不足時の検査処理に失敗しました。Thunderbirdで対象を確認して再検査してください。");
      await notify(interrupted);
      try { await finishOverflow(interrupted); } catch { overflowPending = null; wakeOverflow(); }
    }
    const active = records.find(record => record.status === "scanning");
    if (active) {
      active.status = "error";
      active.detail = t("mail046", "検査状態の保存に失敗しました。保存領域を確認して再検査してください。");
      finishScanAttempt(active, active.sha256);
    }
    if (folderScan.active) {
      await folderScan.finish("error", t("mail047", "検査状態の保存などに失敗したため停止しました。結果を確認して改めて開始してください。")).catch(() => {});
    }
    throw error;
  } finally {
    client?.close();
    running = false;
  }
}

async function scanSelection() {
  if (lastMailTab === undefined) {
    const tabs = await api.mailTabs.query({});
    lastMailTab = (tabs.find(tab => tab.active) || tabs[0])?.id;
  }
  if (lastMailTab === undefined) throw new Error(t("mail048", "メール一覧で対象を選択してください。"));
  const selected = await api.mailTabs.getSelectedMessages(lastMailTab);
  if (!selected.messages.length) throw new Error(t("mail048", "メール一覧で対象を選択してください。"));
  await enqueue(selected, "manual");
}

let initializationError = null;
async function initialize() {
  const data = await api.storage.local.get(["directMigrationBackup", "settings", "records", "overflowPending", "overflowReport", "issue", "folderJob", "folderCheckpoint", "lastHealth", "lastDefinitionUpdate", "lastScan", "helperRemoved", "installation"]);
  directMigrationBackup = data.directMigrationBackup || null;
  if (DIRECT && !directMigrationBackup) {
    directMigrationBackup = data.settings || data.records?.length ? await api.clamDirect.backup(JSON.stringify(data)) : { notNeeded: true };
    await api.storage.local.set({ directMigrationBackup });
  }
  settings = normalizeAutomaticSettings(data.settings);
  records = Array.isArray(data.records) ? data.records : [];
  overflowPending = data.overflowPending || null;
  overflowReport = data.overflowReport || null;
  if (overflowReport) overflowReport.recent = (overflowReport.recent || []).slice(0, 20);
  issue = typeof data.issue === "string" ? data.issue : "";
  lastHealth = data.lastHealth || null;
  lastDefinitionUpdate = Math.min(Date.now(), Number(data.lastDefinitionUpdate) || 0);
  helperRemoved = !DIRECT && data.helperRemoved === true;
  installation = data.installation || null;
  lastScan = data.lastScan || records.filter(record => record.engine &&
    ["clean", "detected", "incomplete", "deleted", "advisory"].includes(record.status))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))[0] || null;
  if (lastScan && !lastScan.checkedAt) lastScan = { engine: lastScan.engine,
    checkedAt: lastScan.updatedAt, status: lastScan.status };
  folderScan.restore(data.folderJob, data.folderCheckpoint);
  // Old versions kept only summary/history. Recover verifiable progress from retained results.
  if (data.folderJob && !data.folderCheckpoint) {
    for (const record of records) {
      if (record.folderJobId === data.folderJob.id && record.sha256 &&
          !["queued", "scanning"].includes(record.status)) {
        folderScan.remember(await checkpointHint(record.locator), record.sha256);
      }
    }
  }
  let retryInterrupted = false;
  // Older builds saved definition failures as ordinary per-message errors.
  const oldDefinitionFailures = new Set([
    "定義が不足しているか古くなっています。FreshClamで更新してください。",
    "Definitions are missing or outdated. Update them with FreshClam.",
    "定義を読み込めません。更新完了後に再試行してください。",
    "Cannot read the definitions. Retry after the update finishes."
  ]);
  for (const record of [...records, ...(overflowPending ? [overflowPending] : []), ...(overflowReport?.recent || [])]) {
    if (DIRECT && record.status === "error" && record.source === "automatic" && !record.review &&
        records.includes(record) && settings.enabled && settings.accountIds.includes(record.receivedAccountId || record.locator?.accountId) &&
        oldDefinitionFailures.has(record.detail)) {
      record.status = "queued";
      record.nextRetry = null;
      record.attempts = 0;
      delete record.detailMessages;
      record.detail = t("definitionWaiting", "ウイルス定義の更新待ちです。更新後に自動で検査します。");
    }
    if (record.quarantine?.status === "moving") {
      record.quarantine.status = "error";
      record.quarantine.detail = t("qInterrupted", "隔離中に終了しました。元のフォルダーと隔離先を確認してください。自動で再移動はしません。");
    }
    if (record.bulkRetryId) {
      retryInterrupted = true;
      if (record.status === "queued" && record.bulkRetryBefore) restoreRetryRecord(record);
      else if (record.status === "scanning") {
        record.status = "incomplete";
        record.unscannedReason = "bulkInterrupted";
        record.updatedAt = new Date().toISOString();
        record.detail = t("bulkRetryInterrupted", "一括再検査が中断され、このメールの結果は未確認です。必要に応じて再検査してください。");
        delete record.detailMessages;
        record.nextRetry = null;
        finishScanAttempt(record, record.sha256);
      }
      delete record.bulkRetryId; delete record.bulkRetryBefore;
    }
    record.messageId = null;
    record.session = null;
    if (record.status === "scanning" || (record.source === "folder" && record.status === "queued")) {
      record.status = record.source === "folder" ? "error" : "queued";
      delete record.detailMessages;
      record.detail = record.source === "folder" ? t("mail049", "フォルダー検査中に終了したため、このメールの結果は未確認です。") : t("mail050", "前回中断された検査を再開します。");
      if (record.source === "folder") record.nextRetry = null;
    }
    if (record.status === "queued" && record.moveDeadline > Date.now()) {
      setTimeout(() => { void ready.then(drain).catch(report); }, record.moveDeadline - Date.now());
    }
  }
  if (retryInterrupted) issue = [issue, t("bulkRetryRestart", "一括再検査が中断されました。検査結果を確認してください。未着手の履歴は保持しています。")].filter(Boolean).join(" ");
  excludePausedAutomatic();
  await api.menus.removeAll();
  api.menus.create({ id: "scan", title: t("mail051", "ClamAVで選択メールを検査"), contexts: ["message_list"] });
  api.menus.create({ id: "scan-folder", title: t("mail052", "ClamAVでフォルダーを検査"), contexts: ["folder_pane"] });
  await save();
  await helperInfo();
  await updateBadge();
}
function beginInitialization() {
  initializationError = null;
  return initialize().catch(error => { initializationError = error; report(error); throw error; });
}
let ready = beginInitialization();

api.messages.onNewMailReceived.addListener((folder, list) => {
  void ready.then(() => enqueue(list, "automatic", folder)).catch(report);
}, true);
// External moves (including Undo) update the display only after content
// verification. Our own quarantine/deletion operations retain their own locks.
api.messages.onMoved?.addListener((originals, moved) => {
  const work = async () => {
    await ready;
    const oldMessages = [], newMessages = [];
    for await (const message of messagePages(api.messages, originals)) oldMessages.push(message);
    for await (const message of messagePages(api.messages, moved)) newMessages.push(message);
    // Cross-account moves can change the account but preserve the envelope.
    const envelopeKey = saved => JSON.stringify([saved.headerMessageId, saved.author, saved.subject, saved.date]);
    const originalsByEnvelope = new Map(), destinationsByEnvelope = new Map();
    for (const message of oldMessages) {
      const key = envelopeKey(locator(message));
      originalsByEnvelope.set(key, (originalsByEnvelope.get(key) || 0) + 1);
    }
    for (const message of newMessages) {
      if (!realFolder(message.folder) || message.external) continue;
      const key = envelopeKey(locator(message));
      if (!destinationsByEnvelope.has(key)) destinationsByEnvelope.set(key, []);
      destinationsByEnvelope.get(key).push(message);
    }
    let changed = false;
    for (const old of oldMessages) {
      const saved = locator(old);
      const key = envelopeKey(saved);
      const candidates = destinationsByEnvelope.get(key) || [];
      const uniqueMove = candidates.length === 1 && originalsByEnvelope.get(key) === 1;
      if (candidates.length) rememberRecent(recentMoves, position(old), { original: saved, destination: uniqueMove ? candidates[0] : null });
      else recentMoves.delete(position(old));
      const overflow = recentOverflow.get(position(old));
      const previousOverflow = overflow?.expires > Date.now() ? overflow.record : null;
      const tracked = [...new Set([...records, ...(overflowReport?.recent || []), ...(overflowPending ? [overflowPending] : []),
        ...(previousOverflow ? [previousOverflow] : [])])];
      const eligible = tracked.filter(record => sameEnvelope(old, record.locator) &&
        old.folder?.path === record.locator.folder?.path &&
        (record.session !== session || !Number.isInteger(record.messageId) || record.messageId === old.id));
      const incoming = uniqueMove && recentIncoming.get(position(candidates[0]));
      if (!eligible.length && uniqueMove && (old.new || candidates[0].new ||
          (incoming?.expires > Date.now() && sameEnvelope(candidates[0], incoming.locator))) &&
          settings.accountIds.includes(accountOf(old)) && !settings.accountIds.includes(accountOf(candidates[0]))) {
        void enqueue({ messages: [candidates[0]] }, "automatic", old.folder).catch(report);
      }
      if (eligible.length !== 1) continue;
      const record = eligible[0];
      if (deleting.has(record.key) || record.status === "deleted") continue;
      const hash = record.sha256 || record.lastResult?.sha256;
      if (!hash && (record.session !== session || record.messageId !== old.id ||
          !["queued", "scanning"].includes(record.status))) continue;
      if (!hash && record.source === "automatic" && candidates.length && !uniqueMove) {
        record.moveConflict = true;
        changed = true;
        continue;
      }
      const before = JSON.stringify([record.locator, record.messageId, record.session, record.quarantine?.status]);
      if (candidates.length > 20) continue;
      // Pending work with no prior digest has no verdict to transfer. A unique
      // move-event target can redirect it; drain still reads/verifies its bytes.
      const matches = !hash && uniqueMove ? [...candidates] : [];
      if (hash) for (const candidate of candidates) {
        try { if (await sha256(await rawBytes(candidate.id)) === hash) matches.push(candidate); }
        catch { /* An unreadable move cannot transfer a prior verdict. */ }
      }
      if (matches.length !== 1 || (record.sha256 || record.lastResult?.sha256) !== hash || deleting.has(record.key) || record.status === "deleted" ||
          JSON.stringify([record.locator, record.messageId, record.session, record.quarantine?.status]) !== before) continue;
      const destination = currentRecord(matches[0], record);
      if (destination && record.source === "automatic" && !record.lastResult) {
        if (record.status === "queued") {
          discardIncoming(record);
          changed = true;
          continue;
        }
        if (destination.source === "automatic" && destination.status === "queued" && !destination.lastResult) discardIncoming(destination);
      }
      if (record.source === "automatic") record.receivedAccountId ??= record.locator.accountId;
      refreshQuarantineLocation(record, matches[0]);
      if (record === previousOverflow) {
        recentOverflow.delete(position(old));
        rememberRecent(recentOverflow, position(matches[0]), { record });
      }
      delete record.moveConflict;
      record.session = session;
      if (record.moveDeadline) movedWhileWaiting.add(record);
      changed = true;
    }
    if (changed) {
      excludePausedAutomatic();
      await save();
      void drain().catch(report);
    }
  };
  // Incoming overflow work can hold the enqueue queue until its scan finishes.
  // Movement must be able to wake that scan independently.
  moveEvents = moveEvents.then(work).catch(report);
});
api.mailTabs.onSelectedMessagesChanged.addListener(tab => { lastMailTab = tab.id; });
api.menus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "scan-folder") {
    void ready.then(async () => {
      if (!folderScan.active) {
        const folders = info.selectedFolders || (info.selectedFolder ? [info.selectedFolder] : []);
        if (folders.length !== 1) throw new Error(t("mail053", "フォルダーを1つ選択してください。"));
        await chooseFolder(folders[0]);
      }
      await openDashboard();
    }).catch(report);
    return;
  }
  if (info.menuItemId !== "scan") return;
  if (tab?.id !== undefined) lastMailTab = tab.id;
  void ready.then(() => info.selectedMessages ? enqueue(info.selectedMessages, "manual") : scanSelection())
    .then(() => { resultsRequest = crypto.randomUUID(); return openDashboard(); }).catch(report);
});
api.browserAction.onClicked.addListener(() => {
  void ready.then(async () => {
    if (toolbarState().setup) setupRequest = crypto.randomUUID();
    else if (records.some(needsAttention) || overflowReport?.total || issue) resultsRequest = crypto.randomUUID();
    await openDashboard();
  }).catch(report);
});
api.notifications.onClicked.addListener(() => { resultsRequest = crypto.randomUUID(); void openDashboard().catch(report); });
api.runtime.onInstalled.addListener(() => { void openDashboard().catch(report); });

api.runtime.onMessage.addListener(async (request, sender) => {
  if (sender.id !== api.runtime.id || sender.url !== api.runtime.getURL("dashboard.html")) return undefined;
  try {
    // Retry only on an explicit connection check. Polling and mail operations
    // must not repeatedly initialize or run against partially recovered state.
    if (request.type === "health" && initializationError) {
      ready = beginInitialization();
      void ready.then(drain).catch(report);
    }
    await ready;
    if ((maintenanceActive() || helperRemoved) && !["state", "helperInfo", "helperApply", "helperCancel", "helperMarkRemoved", "health"].includes(request.type)) {
      throw new Error(t("mail054", "補助プログラムの管理中か削除後です。導入を確認してから操作してください。"));
    }
    if (batchProgress?.active && ["quarantine", "review"].includes(batchProgress.operation) && !["state", "cancelBatch", "helperInfo", "health"].includes(request.type)) throw new Error(t("qBusy", "このメールは処理中です。"));
    switch (request.type) {
      case "state":
        return { ok: true, directMigrationBackup, settings, records, overflowPending, overflowReport, issue, lastHealth, lastScan, resultsRequest, setupRequest, installation, helperRemoved, maintenance: maintenanceActive(), batch: batchProgress, folderRequest,
          folderJob: folderScan.snapshot(), accounts: (await api.accounts.list())
          .filter(account => ["imap", "pop3", "none"].includes(account.type))
          .map(account => ({ id: account.id, name: account.name, type: account.type })) };
      case "helperInfo":
        return { ok: true, installation: await helperInfo(), health: lastHealth };
      case "helperPlan": {
        if (DIRECT) throw new Error(t("directNoSetup", "この拡張では補助プログラムの別途導入・更新は不要です。"));
        if (running || folderScan.active || batchProgress?.active || deleting.size) throw new Error(t("mail055", "検査・削除の処理が終了してから操作してください。フォルダー検査中は先に中止してください。"));
        maintenanceGeneration++;
        const client = new NativeClient(api.runtime);
        pendingMaintenance = { client, token: null, expires: Date.now() + 300000, operation: request.operation };
        try {
          const plan = await client.request("managePlan", { operation: request.operation, package: request.package });
          if (plan.status !== "prepared" || !plan.token) throw new Error(plan.detail || t("mail056", "管理機能が未対応です。同梱のCLIファイルを利用してください。"));
          pendingMaintenance.token = plan.token;
          return { ok: true, plan };
        } catch (error) { releaseMaintenance(); void drain().catch(report); throw error; }
      }
      case "helperCancel":
        if (pendingMaintenance && request.token === pendingMaintenance.token && !pendingMaintenance.applying) {
          releaseMaintenance(); void drain().catch(report);
        }
        return { ok: true };
      case "helperApply": {
        const pending = pendingMaintenance;
        if (!pending || request.token !== pending.token) throw new Error(t("mail057", "管理操作の確認が無効です。"));
        if (pending.applying) throw new Error(t("mail058", "管理操作は既に実行中です。"));
        if (Date.now() > pending.expires) {
          releaseMaintenance(); throw new Error(t("mail059", "管理操作の確認が期限切れです。"));
        }
        pending.applying = true;
        const removing = pending.operation === "uninstall";
        try {
          if (removing) {
            helperRemoved = true;
            settings = { ...settings, enabled: false, accountIds: [] };
            excludePausedAutomatic();
            await save();
          }
          const result = await pending.client.request("manageApply", { token: pending.token }, 60000);
          if (!["removed", "updated"].includes(result.status)) throw new Error(result.detail || t("mail060", "補助プログラムの処理を完了できませんでした。"));
          installation = { state: result.status === "removed" ? "removed" : "managed",
            version: result.version, healthy: true, retained: result.retained || [],
            detail: result.status === "removed" ? t("mail061", "補助プログラムを削除しました。拡張の削除を続けられます。") : t("mail062", "補助プログラムを更新・修復しました。") };
          try { await save(); } catch { installation.detail += t("mail063", " 状態の保存に失敗したため、この画面で結果を確認してください。"); }
          return { ok: true, installation };
        } catch (error) {
          if (removing) {
            installation = { state: "unavailable", detail: t("mail064", "削除の完了を確認できませんでした。導入を確認するか、CLIのstatus/uninstallで状態を確認してください。") };
            await save().catch(report);
          }
          throw error;
        } finally { releaseMaintenance(); void drain().catch(report); }
      }
      case "helperMarkRemoved":
        if (DIRECT) throw new Error(t("directNoSetup", "この拡張では補助プログラムの別途導入・更新は不要です。"));
        if (request.acknowledged !== true || running || folderScan.active || batchProgress?.active || deleting.size) throw new Error(t("mail065", "処理を停止し、Terminalで補助プログラムの削除が完了したことを確認してください。"));
        helperRemoved = true;
        settings = { ...settings, enabled: false, accountIds: [] };
        excludePausedAutomatic();
        installation = { state: "removed", detail: t("mail066", "Terminalでの削除完了を利用者が確認しました。") };
        await save();
        return { ok: true };
      case "settings": {
        const ids = (await api.accounts.list()).map(account => account.id);
        const previous = settings;
        const candidate = validateSettings(request.settings, ids);
        const quarantine = await validateQuarantine(api, request.settings.quarantine, ids, previous.quarantine);
        for (const [accountId, config] of Object.entries(quarantine || {})) {
          const old = previous.quarantine?.[accountId];
          if (config.auto) config.activation = old?.auto && old.folderId === config.folderId && old.path === config.path && old.activation ? old.activation : crypto.randomUUID();
        }
        settings = { ...candidate, ...(quarantine ? { quarantine } : {}) };
        const previousHealth = lastHealth;
        if (previous.definitionSource !== settings.definitionSource) lastHealth = null;
        const excluded = excludePausedAutomatic();
        try { await save(); }
        catch (error) { settings = previous; lastHealth = previousHealth; restoreExcluded(excluded); await updateBadge().catch(() => {}); throw error; }
        void drain().catch(report);
        return { ok: true };
      }
      case "health": {
        if (maintenanceActive()) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
        await helperInfo();
        return { ok: true, health: lastHealth };
      }
      case "scanSelection":
        await scanSelection();
        return { ok: true };
      case "folderChoices":
        return listFolderChoices();
      case "folderContext":
        if (request.folderIds !== undefined) {
          const ids = request.folderIds;
          if (!Array.isArray(ids) || !ids.length || ids.length > 5000 || ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) throw new Error(t("foldersInvalid", "同じアカウントの通常のメールフォルダーを選択してください。"));
          return { ok: true, ...await chooseFolders(ids.map(id => ({ id }))) };
        }
        if (request.folderId !== undefined) {
          if (typeof request.folderId !== "string" || !request.folderId) throw new Error(t("mail067", "検査するフォルダーを選択してください。"));
          return { ok: true, ...await chooseFolder(await api.folders.get(request.folderId, false)) };
        }
        return { ok: true, ...await currentFolder() };
      case "folderCancel":
        if (folderRequest?.token === request.token) folderRequest = null;
        return { ok: true };
      case "folderStart": {
        if (!folderRequest || folderRequest.token !== request.token) throw new Error(t("mail068", "フォルダーの選択が変わりました。選び直してください。"));
        if (typeof request.includeSubfolders !== "boolean") throw new Error(t("mail069", "サブフォルダーの選択が不正です。"));
        const context = folderRequest, folders = context.folders || [context.folder];
        const checkedSource = await requireFolderScanner();
        const current = await refreshScanFolders(api, folders);
        if (checkedSource !== settings.definitionSource) throw new Error(t("definitionSourceMismatch", "選択したウイルス定義の参照先を確認できません。"));
        if (folderRequest !== context || !current) throw new Error(t("mail070", "フォルダーが見つからないか、場所が変わりました。選び直してください。"));
        const job = await folderScan.start(current.map((folder, index) => ({ ...folder, displayNames: folders[index].displayNames })), request.includeSubfolders);
        folderRequest = null;
        void folderScan.collecting.catch(report);
        return { ok: true, job };
      }
      case "folderResume": {
        if (request.jobId !== folderScan.job?.id || !folderScan.resumable) throw new Error(t("mail071", "この検査は再開できません。画面を更新してください。"));
        const job = folderScan.job, folders = job.folders || [job.folder];
        const checkedSource = await requireFolderScanner();
        const current = await refreshScanFolders(api, folders);
        if (checkedSource !== settings.definitionSource) throw new Error(t("definitionSourceMismatch", "選択したウイルス定義の参照先を確認できません。"));
        if (folderScan.job !== job || !current) throw new Error(t("mail072", "元のフォルダーが見つからないか、場所が変わりました。"));
        await folderScan.resume(current);
        void folderScan.collecting.catch(report);
        return { ok: true };
      }
      case "folderDelete":
        if (!folderScan.job || request.jobId !== folderScan.job.id) throw new Error(t("mail073", "検査の対象が変わりました。画面を更新してください。"));
        await folderScan.remove();
        folderRequest = null;
        return { ok: true };
      case "folderStop":
        if (request.jobId !== folderScan.job?.id) throw new Error(t("mail073", "検査の対象が変わりました。画面を更新してください。"));
        await folderScan.stop();
        return { ok: true };
      case "retry": {
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        const record = records.find(item => item.key === request.key);
        if (!record || deleting.has(record.key) || ["scanning", "queued", "deleted"].includes(record.status)) {
          throw new Error(t("mail074", "この結果は再検査できません。"));
        }
        rememberResult(record);
        record.status = "queued";
        delete record.unscannedReason;
        record.source = "manual";
        record.attempts = 0;
        record.nextRetry = null;
        record.folderJobId = null;
        await save();
        void drain().catch(report);
        return { ok: true };
      }
      case "retryMany": {
        const keys = requestedKeys(request.keys);
        const targets = keys.map(key => records.find(record => record.key === key));
        if (targets.some(record => !record || deleting.has(record.key) || !canRetry(record))) throw new Error(t("mail075", "再検査できない結果が含まれています。選び直してください。"));
        const progress = startBatch("retry", targets.length);
        retryContext = { id: progress.id, entries: new Map(targets.map(record => [record.key, record])) };
        for (const record of targets) {
          const before = { ...record };
          rememberResult(record);
          Object.assign(record, { bulkRetryId: progress.id, bulkRetryBefore: before, unscannedReason: null,
            status: "queued", source: "manual", attempts: 0, nextRetry: null, folderJobId: null });
        }
        try { await save(); }
        catch (error) {
          for (const record of targets) restoreRetryRecord(record);
          retryContext = null; progress.active = false; throw error;
        }
        void drain().catch(report);
        return { ok: true, count: targets.length };
      }
      case "reviewMany": {
        requestedKeys(request.keys);
        if (typeof request.reviewed !== "boolean" || typeof request.note !== "string" || request.note.length > 1000) throw new Error(t("reviewInvalid", "確認状態の指定が不正です。"));
        if (batchProgress?.active || running || folderScan.active || deleting.size) throw new Error(t("reviewWait", "検査・削除の処理が終わってから確認状態を変更してください。"));
        const targets = request.keys.map(key => records.find(record => record.key === key));
        if (targets.some(record => !record || !(request.reviewed ? canReview(record) : canUnreview(record)) ||
            request.stamps?.[record.key] !== reviewStamp(record))) throw new Error(t("reviewChanged", "検査結果が変わりました。選び直してください。"));
        const progress = startBatch("review", targets.length);
        try {
          for (const record of targets) {
            if (progress.stopRequested) break;
            if (request.stamps[record.key] !== reviewStamp(record)) throw new Error(t("reviewChanged", "検査結果が変わりました。選び直してください。"));
            deleting.add(record.key);
            try {
              let fingerprint = record.sha256 ? "sha256:" + record.sha256 : null;
              if (request.reviewed && !fingerprint) {
                try { fingerprint = (await verified(record)).fingerprint; } catch { /* Acknowledge the result, but do not carry it through a rescan. */ }
              }
              if (request.stamps[record.key] !== reviewStamp(record)) throw new Error(t("reviewChanged", "検査結果が変わりました。選び直してください。"));
              const previous = record.review;
              if (request.reviewed) record.review = { at: new Date().toISOString(), note: request.note.trim(),
                resultHash: record.sha256 || null, reason: reviewReason(record), fingerprint };
              else delete record.review;
              try { await save(); }
              catch (error) { if (previous) record.review = previous; else delete record.review; throw error; }
            } finally { deleting.delete(record.key); }
            progress.completed++;
            await yieldBatch();
          }
        } catch (error) { progress.error = true; throw error; }
        finally { progress.active = false; progress.cancelled = progress.total - progress.completed; void drain().catch(report); }
        return { ok: true, count: progress.completed };
      }
      case "quarantineMany": {
        requestedKeys(request.keys);
        if (batchProgress?.active || running || folderScan.active || deleting.size) throw new Error(t("qWait", "検査・削除の処理が終わってから隔離してください。"));
        if (!await api.permissions.contains({ permissions: ["messagesMove"] })) throw new Error(t("qPermission", "隔離にはメール移動の権限が必要です。"));
        const targets = request.keys.map(key => records.find(record => record.key === key));
        if (targets.some(record => !canQuarantine(record))) throw new Error(t("qDetectedOnly", "隔離できるのは脅威を検出したメールだけです。"));
        const configs = structuredClone(settings.quarantine || {});
        if (!request.hashes || targets.some(record => request.hashes[record.key] !== record.sha256 ||
            JSON.stringify(request.destinations?.[record.locator.accountId]) !== JSON.stringify(configs[record.locator.accountId]))) throw new Error(t("qChanged", "対象または隔離先が変わりました。もう一度確認してください。"));
        if (running || folderScan.active || deleting.size) throw new Error(t("qWait", "検査・削除の処理が終わってから隔離してください。"));
        const progress = startBatch("quarantine", targets.length);
        try {
          for (const record of targets) {
            if (progress.stopRequested) break;
            if (await quarantineRecord(record, configs[record.locator.accountId])) progress.moved = (progress.moved || 0) + 1;
            else progress.failed++;
            progress.completed++;
            await save();
            await yieldBatch();
          }
        } finally { progress.active = false; progress.cancelled = progress.total - progress.completed; void drain().catch(report); }
        return { ok: true, moved: progress.moved || 0, failed: progress.failed };
      }
      case "cancelBatch": {
        const progress = batchProgress;
        if (!progress?.active || request.id !== progress.id) return { ok: true };
        progress.stopRequested = true;
        if (progress.operation === "retry" && retryContext) {
          for (const [key, record] of retryContext.entries) {
            if (record.status !== "queued") continue;
            restoreRetryRecord(record); retryContext.entries.delete(key); progress.cancelled++;
          }
          if (!retryContext.entries.size) { retryContext = null; progress.active = false; }
          await save();
        }
        return { ok: true };
      }
      case "prepareForget": {
        const keys = requestedKeys(request.keys);
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        const targets = keys.map(key => records.find(record => record.key === key));
        if (targets.some(record => !record || !canForget(record) || deleting.has(record.key))) throw new Error(t("forgetChanged", "履歴の状態が変わりました。選び直してください。"));
        for (const [token, entry] of historyTickets) if (entry.expires < Date.now()) historyTickets.delete(token);
        if (historyTickets.size >= 10) throw new Error(t("mail023", "未完了の確認が多いため、ほかの確認画面を閉じてやり直してください。"));
        const token = crypto.randomUUID();
        historyTickets.set(token, { expires: Date.now() + 300000, entries: targets.map(record => ({ key: record.key, fingerprint: JSON.stringify(record) })) });
        return { ok: true, token, targets: targets.map(record => ({ key: record.key, author: record.locator.author || "", subject: record.locator.subject || t("mail022", "件名なし"),
          accountId: record.locator.accountId, folderInfo: record.locator.folder, status: record.status, signatures: record.signatures || [] })) };
      }
      case "cancelForget": historyTickets.delete(request.token); return { ok: true };
      case "forgetMany": {
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        const ticket = historyTickets.get(request.token); historyTickets.delete(request.token);
        if (!ticket || ticket.expires < Date.now()) throw new Error(t("mail076", "削除確認が期限切れです。選び直してください。"));
        const keys = new Set(ticket.entries.filter(entry => {
          const record = records.find(record => record.key === entry.key);
          return record && canForget(record) && !deleting.has(record.key) && JSON.stringify(record) === entry.fingerprint;
        }).map(entry => entry.key));
        records = records.filter(record => !keys.has(record.key));
        batchProgress = null;
        await save();
        return { ok: true, keys: [...keys], count: keys.size, skipped: ticket.entries.length - keys.size };
      }
      case "prepareDeleteBatch":
        return await prepareBatch(request.keys);
      case "cancelDeleteBatch":
        batchTickets.delete(request.token);
        return { ok: true };
      case "deleteBatch": {
        if (batchProgress?.active) throw new Error(t("mail016", "一括削除の処理中です。"));
        const batch = batchTickets.get(request.token);
        batchTickets.delete(request.token);
        if (!batch || batch.expires < Date.now()) throw new Error(t("mail076", "削除確認が期限切れです。選び直してください。"));
        const progress = startBatch("delete", batch.tickets.length);
        const results = [];
        try {
          for (const ticket of batch.tickets) {
            if (progress.stopRequested) break;
            try {
              await executeDeletion(ticket);
              batchProgress.deleted++;
              results.push({ key: ticket.key, deleted: true });
            } catch (error) {
              batchProgress.failed++;
              results.push({ key: ticket.key, deleted: false, error: error.message || t("mail077", "削除に失敗しました。") });
            }
            batchProgress.completed++;
            if (batchProgress.completed % 25 === 0) await yieldBatch();
          }
          progress.cancelled = progress.total - progress.completed;
          return { ok: true, results, cancelled: progress.cancelled };
        } finally { batchProgress.active = false; }
      }
      case "clearOverflow": {
        const before = overflowReport;
        overflowReport = null;
        try { await save(); } catch (error) {
          // Incoming inspection can finish while the clear operation is saving.
          // Restore the cleared totals without discarding those newer results.
          if (!overflowReport) overflowReport = before;
          else if (before) {
            overflowReport.total += before.total;
            for (const [status, count] of Object.entries(before.counts)) overflowReport.counts[status] = (overflowReport.counts[status] || 0) + count;
            overflowReport.recent = [...overflowReport.recent, ...before.recent].slice(0, 20);
          }
          throw error;
        }
        return { ok: true };
      }
      case "openOverflow": {
        const record = overflowReport?.recent.find(record => record.key === request.key);
        if (!record?.sha256) throw new Error(t("mail078", "検査対象を照合できません。メール一覧から確認してください。"));
        const { message } = await verified(record);
        if (!overflowReport?.recent.includes(record)) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        await api.messageDisplay.open({ messageId: message.id, location: "tab" });
        return { ok: true };
      }
      case "open": {
        const record = records.find(item => item.key === request.key);
        if (!record || record.status === "deleted" || deleting.has(record.key) || !record.sha256) throw new Error(t("mail078", "検査対象を照合できません。メール一覧から確認してください。"));
        const message = await resolveRecord(record);
        if (await sha256(await rawBytes(message.id)) !== record.sha256) {
          throw new Error(t("mail079", "メール内容が検査時から変わっています。再検査してください。"));
        }
        refreshQuarantineLocation(record, message);
        await save();
        await api.messageDisplay.open({ messageId: message.id, location: "tab" });
        return { ok: true };
      }
      case "prepareDelete": {
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        if (!await api.permissions.contains({ permissions: ["messagesDelete"] })) {
          throw new Error(t("mail017", "完全削除の権限がありません。削除ボタンからもう一度操作してください。"));
        }
        const record = deletable(request.key);
        const hash = record.sha256;
        const { message, fingerprint } = await verified(record);
        if (deletable(record.key).sha256 !== hash) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        const token = crypto.randomUUID();
        for (const [key, ticket] of deletionTickets) {
          if (ticket.expires < Date.now() || ticket.key === record.key) deletionTickets.delete(key);
        }
        deletionTickets.set(token, { key: record.key, hash, fingerprint, position: position(message),
          expires: Date.now() + 60000 });
        return { ok: true, token, author: message.author || t("mail021", "差出人なし"),
          subject: message.subject || t("mail022", "件名なし"), folder: message.folder.name || message.folder.path || "", folderInfo: message.folder,
          accountId: message.folder.accountId, status: record.status, signatures: record.signatures || [] };
      }
      case "cancelDelete":
        deletionTickets.delete(request.token);
        return { ok: true };
      case "deletePermanently": {
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        const ticket = deletionTickets.get(request.token);
        deletionTickets.delete(request.token);
        if (!ticket || ticket.key !== request.key || ticket.expires < Date.now()) {
          throw new Error(t("mail081", "削除確認が無効か期限切れです。もう一度操作してください。"));
        }
        return await executeDeletion(ticket);
      }
      case "clear":
        if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
        // This removes only generated results, never messages. The page asks
        // for confirmation before sending this request.
        records = records.filter(record => deleting.has(record.key) || ["scanning", "queued"].includes(record.status));
        issue = "";
        await save();
        await updateBadge();
        return { ok: true };
      default: throw new Error(t("mail082", "未対応の操作です。"));
    }
  } catch (error) { return { ok: false, error: error.message || t("mail083", "操作に失敗しました。"), ...(error.setupRequired ? { setupRequired: true } : {}), ...(initializationError ? { startupFailed: true } : {}) }; }
});

// Timers are sufficient for a persistent MV2 background page. Restart recovery
// uses persisted records, not timers or Thunderbird's ephemeral numeric IDs.
setInterval(() => {
  void ready.then(async () => {
    if (pendingMaintenance && !pendingMaintenance.applying && Date.now() > pendingMaintenance.expires) releaseMaintenance();
    if (maintenanceActive() || helperRemoved) return;
    for (const record of records) {
      if (scanFailed(record) && record.nextRetry && record.nextRetry <= Date.now() &&
          (record.source === "manual" || (settings.enabled && settings.accountIds.includes(record.receivedAccountId || record.locator.accountId)))) {
        record.status = "queued";
        record.nextRetry = null;
      }
    }
    await drain();
  }).catch(report);
}, 10000);
void ready.then(drain).catch(report);
