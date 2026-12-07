import { IncomingQueue } from "./incoming-queue.mjs";
import { AutomaticIdle } from "./automatic-idle.mjs";
import { ReceiptBudget } from "./receipt-budget.mjs";
import { toolbarUpdates } from "./toolbar-updates.mjs";
import { StateStorage, readStoredState } from "./state-storage.mjs";
import { ScanConnection } from "./scan-connection.mjs";
import { permissionHealth, readScannerHealth, applyScannerHealth, scannerReady } from "./scanner-health.mjs";
import { rememberResult, finishScanAttempt, retainKnownDetection, scanFailed } from "./scan-history.mjs";
import { directRuntime } from "./direct-transport.mjs";
import { scanPolicy, defaultScanPolicy, advisoryNotifies } from "./scan-policy.mjs";
import { canReview, canUnreview, reviewReason, reviewStamp, reconcileReview } from "./review.mjs";
import { validateQuarantine, moveToQuarantine, inQuarantine, quarantineCandidates, canQuarantine, refreshQuarantineLocation } from "./quarantine.mjs";
import { t } from "./i18n.mjs";
import { toolbarNotice } from "./installation.mjs";
import {
  MAX_TRANSFER_BYTES, SCAN_INPUT_TIMEOUT_MS, REVIEW_FINGERPRINT_TIMEOUT_MS, DEFAULTS, LABELS, NativeClient, accountOf, locator, sameEnvelope,
  validateSettings, messagePages, sha256, encryptedZipOnly, needsAttention, receiptAccount, pausedAutomatic, normalizeAutomaticSettings
} from "./core.mjs";
import { canDelete, canForget, canRetry, receiptResultLabel } from "./results.mjs";
import { FolderScan, FOLDER_STATES, realFolder, checkpointHint, refreshScanFolders } from "./folder-scan.mjs";

const api = messenger;
const incomingQueue = new IncomingQueue(api.storage.local);
const toolbar = toolbarUpdates(api.browserAction);
const stateStorage = new StateStorage(api.storage.local);
const DIRECT = directRuntime(api.runtime);
const scanConnection = new ScanConnection(() => new NativeClient(api.runtime, settings.definitionSource), DIRECT ? {} : { idleMs: 0 });
let directMigrationBackup = null, incrementalMigrationBackup = null;
const session = crypto.randomUUID();
const MAX_RECORDS = 1000;
const inputTimers = { set: globalThis.setTimeout.bind(globalThis), clear: globalThis.clearTimeout.bind(globalThis) };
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
    overflowReport ||= { total: 0, counts: {}, recent: [] };
    overflowReport.total++;
    if (encryptedZipOnly(record)) overflowReport.encryptedZipCount = (overflowReport.encryptedZipCount || 0) + 1;
    overflowReport.counts[record.status] = (overflowReport.counts[record.status] || 0) + 1;
    overflowReport.updatedAt = new Date().toISOString();
    if (needsAttention(record)) overflowReport.recent = [record, ...overflowReport.recent].slice(0, 20);
  }
  overflowPending = null;
  try { await save(); } finally { wakeOverflow(); }
}
let issue = "";
let running = false;
let lastMailTab;
let writes = Promise.resolve();
let settingsChanges = Promise.resolve();
let recordChanges = Promise.resolve(), recordStaging = null;
let manualMutations = Promise.resolve();
let automaticReceipts = 0;
const pendingReceipts = new Set();
const automaticIdle = new AutomaticIdle(api.idle, () => { void ready.then(drain).catch(report); }, api.windows);
const receiptBudget = new ReceiptBudget();
let receiptRecovery = null, recoveringReceipts = false;
let savingReceiptRecovery = false, receiptRecoveryDirty = false;
let receiptIssue = null;
let reconcileIncoming = true;
let incomingStorageIssue = null;
let checkingQuarantineReceipts = false;
let automaticQuarantines = Promise.resolve();
const automaticQuarantineTasks = new Set();
const QUARANTINE_TIMEOUT_MS = 60000;
const QUARANTINE_RECEIPT_TIMEOUT_MS = 10000;
const quarantineCheckFailures = new WeakMap();
let moves = Promise.resolve(); // Scheduling only; never waits for list/body I/O.
const moveIntakes = new Set();
const moveJobs = new Map();
let activeMoveProofs = 0;
const moveProofWaiters = [];
const deletionTickets = new Map();
const deleting = new Set();
const batchTickets = new Map();
let deletionPreparation = null;
const cancelledPreparations = new Map();
let batchProgress = null, retryContext = null;
const historyTickets = new Map();
const movedScans = new WeakMap();
const moveRevisions = new WeakMap();
const unverifiedMoves = new WeakMap(), notifiedMoveResults = new WeakMap();
const notificationWork = new WeakMap();
const pendingMoveDuplicates = new WeakMap(), pendingMoveOrigin = new WeakMap();
let folderRequest = null;
let lastHealth = null, lastScan = null;
let resultsRequest = null, resultsFilter = null, setupRequest = null;
let installation = null, helperRemoved = false, pendingMaintenance = null, maintenanceGeneration = 0;
const maintenanceActive = () => Boolean(pendingMaintenance);
function releaseMaintenance() {
  pendingMaintenance?.client.close();
  pendingMaintenance = null;
}
async function helperInfo() {
  if (maintenanceActive()) return installation;
  if (!running) scanConnection.discard();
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
  digestOf: async (message, check) => {
    if (message.headersOnly || message.external) return null;
    return sha256(await rawBytes(message.id, MAX_TRANSFER_BYTES, check));
  },
  changed: () => save(), wake: () => { void drain().catch(report); },
  finished: job => {
    if (!settings.notifications) return;
    // Completion notices must not hold folder progress or the serial scanner.
    void (async () => {
      try {
        await api.notifications.create("folder-" + job.id, { type: "basic", iconUrl: api.runtime.getURL("icon.svg"),
          title: t("mail002", "ClamAV：フォルダー検査 ") + FOLDER_STATES[job.status],
          message: t("mail003", "処理済み$1件、検出$2件、未検査$3件、失敗$4件。結果画面を確認してください。", [job.completed, job.counts.detected, job.counts.incomplete, job.counts.error]) + (job.counts.advisory ? t("scanFolderAdvisory", " 注意情報$1件。", [job.counts.advisory]) : "") });
      } catch { report(t("mail004", "フォルダー検査の通知を表示できません。結果画面を確認してください。")); }
    })();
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

async function verified(record, expectedFingerprint = null, check = () => {}, read = rawBytes, beforeRead) {
  check();
  if ((record.candidateOrigin || record.candidateAttempt) && !record.sha256)
    throw Object.assign(new Error(t("candidateNoProof", "検査した候補の内容を照合できません。")), {unscannedReason:"unverifiedLocation"});
  if ((record.copyCandidate || record.candidateChecks?.length) && !record.sha256)
    throw Object.assign(new Error(t("ambiguousOrigin", "受付時の原本との一致は未確認です。")), {unscannedReason:"ambiguousMessage"});
  const message = await resolveRecord(record, check, beforeRead, read);
  check();
  if (message.external || !message.folder) throw new Error(t("mail010", "保存されているメールを特定できません。"));
  let fingerprint;
  if (record.sha256) {
    const digest = await sha256(await read(message.id, MAX_TRANSFER_BYTES, check, beforeRead));
    check();
    if (digest !== record.sha256) throw Object.assign(new Error(t("mail011", "対象メールが検査時と一致しません。再検査してください。")), { unscannedReason: "contentChanged" });
    fingerprint = "sha256:" + digest;
  } else {
    // Failed/oversized scans may have no scan digest. Establish a confirmation
    // snapshot without loading the entire message or invoking the scanner.
    beforeRead?.();
    const raw = await api.messages.getRaw(message.id, { data_format: "File", decrypt: false });
    check();
    if (!raw || !Number.isSafeInteger(raw.size) || raw.size < 0 || typeof raw.slice !== "function") {
      throw new Error(t("mail012", "削除対象のメール内容を取得できませんでした。"));
    }
    let digest = await sha256(new TextEncoder().encode("clam-mail-check-delete-v1:" + raw.size));
    check();
    for (let offset = 0; offset < raw.size; offset += 512 * 1024) {
      check();
      const buffer = await raw.slice(offset, offset + 512 * 1024).arrayBuffer();
      check();
      const chunk = new Uint8Array(buffer);
      if (chunk.length !== Math.min(512 * 1024, raw.size - offset)) {
        throw new Error(t("mail013", "削除対象のメール内容を最後まで取得できませんでした。"));
      }
      const bytes = new Uint8Array(32 + chunk.length);
      bytes.set(digest.match(/../g).map(value => parseInt(value, 16)));
      bytes.set(chunk, 32);
      digest = await sha256(bytes);
      check();
    }
    fingerprint = "chunked-sha256-v1:" + digest;
  }
  check();
  if (expectedFingerprint && fingerprint !== expectedFingerprint) {
    throw new Error(t("mail014", "確認後にメール内容が変わりました。もう一度確認してください。"));
  }
  refreshQuarantineLocation(record, message);
  return { message, fingerprint };
}

// Carrying a human acknowledgement is optional. Never let its body proof
// hold the serial scanner, or allow an expired lookup to modify live history.
async function carryReviewFingerprint(record, expectedFingerprint) {
  let active = true, timer;
  const expired = () => new Error("Review carry-forward verification expired");
  const check = () => { if (!active) throw expired(); };
  try {
    const identity = moveIdentity(record), status = record.status;
    const copy = structuredClone(record);
    const deadline = new Promise((resolve, reject) => {
      timer = inputTimers.set(() => { active = false; reject(expired()); }, REVIEW_FINGERPRINT_TIMEOUT_MS);
    });
    const result = await Promise.race([verified(copy, expectedFingerprint, check, rawBytes, record.source === "automatic" ? beforeAutomaticRead : undefined), deadline]);
    check();
    if (moveIdentity(record) !== identity || record.status !== status ||
        (!records.includes(record) && record !== overflowPending) || deleting.has(record.key)) return null;
    refreshQuarantineLocation(record, result.message);
    record.session = copy.session;
    return result.fingerprint;
  } catch { return null; } // Keep the result unreviewed when identity is uncertain.
  finally { active = false; inputTimers.clear(timer); }
}

function excludePausedAutomatic(candidates = [...records, ...(overflowPending ? [overflowPending] : [])]) {
  for (const record of candidates) {
    const expired = record.receiptGeneration !== undefined &&
      record.receiptGeneration !== (settings.receiptGenerations?.[receiptAccount(record)] || null);
    if (!pausedAutomatic(record, settings) && !(expired && record.source === "automatic" && record.status === "queued")) continue;
    const previousDetail = record.detail;
    record.status = "incomplete";
    record.unscannedReason = "automaticExcluded";
    record.detail = t("automaticExcludedDetail", "検査待ちの間に自動検査の対象から外れたため、検査していません。必要に応じて再検査してください。") +
      ((record.attempts || 0) > 0 && previousDetail ? " " + t("automaticExcludedPrevious", "前回の説明：$1", [previousDetail]) : "");
    delete record.detailMessages;
    record.nextRetry = null;
    record.updatedAt = new Date().toISOString();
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

// Bound optional background I/O, and invalidate every continuation after expiry.
async function quarantineDeadline(operation, ms, timeoutMessage) {
  let active = true, timer;
  const expired = () => new Error(timeoutMessage || t("qDeadline", "隔離の確認が時間切れになりました。Thunderbirdで元のフォルダーと隔離先を確認してください。自動で再移動はしません。"));
  const check = () => { if (!active) throw expired(); };
  try {
    const deadline = new Promise((resolve, reject) => {
      timer = inputTimers.set(() => { active = false; reject(expired()); }, ms);
    });
    return await Promise.race([operation(check), deadline]);
  } finally { active = false; inputTimers.clear(timer); }
}

function startAutomaticQuarantine(record, config) {
  let identity;
  const digest = record.sha256;
  const target = structuredClone(config);
  automaticQuarantineTasks.add(record);
  deleting.add(record.key); // Protect queued work as well as the active move.
  record.quarantine = { status: "moving", destination: target, updatedAt: new Date().toISOString() };
  identity = moveIdentity(record);
  const admitted = save();
  void admitted.catch(() => {});
  const requested = () => {
    const selected = settings.quarantine?.[record.locator.accountId];
    return settings.enabled && settings.accountIds.includes(record.locator.accountId) && selected?.auto &&
      selected.folderId === target.folderId && selected.path === target.path && selected.activation === target.activation;
  };
  const work = async () => {
    const current = () => {
      if (!automaticQuarantineTasks.has(record) || record.status !== "detected" || record.sha256 !== digest ||
          moveIdentity(record) !== identity || maintenanceActive() || helperRemoved || !requested()) {
        throw new Error(t("qChanged", "対象または隔離先が変わりました。もう一度確認してください。"));
      }
    };
    try {
      await admitted;
      current();
      const copy = structuredClone(record);
      await quarantineDeadline(async deadlineCheck => {
        const check = () => { deadlineCheck(); current(); };
        const commit = async () => {
          check();
          // No body I/O modifies the live record; only a current operation may commit.
          record.quarantine = structuredClone(copy.quarantine);
          if (copy.quarantine?.status === "moved") {
            record.locator = copy.locator; record.messageId = copy.messageId; record.session = copy.session;
          }
          identity = moveIdentity(record);
          await save();
          deadlineCheck();
        };
        const readWhenIdle = async (id, limit, guard) => {
          while (!automaticIdle.canStart(settings)) {
            guard();
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return rawBytes(id, limit, guard);
        };
        await moveToQuarantine(api, copy, target, {
          verified: (item, fingerprint, guard) => verified(item, fingerprint, guard, readWhenIdle),
          rawBytes: readWhenIdle, save: commit, session, automatic: true, check
        });
      }, QUARANTINE_TIMEOUT_MS);
    } catch (error) {
      if (automaticQuarantineTasks.has(record)) {
        record.quarantine = { ...record.quarantine, status: "error", detail: error.message, updatedAt: new Date().toISOString() };
        if (requested() && !records.includes(record) && !overflowReport?.recent.includes(record) && overflowPending !== record) {
          report(t("qUnretainedFailure", "履歴上限で詳細が残っていないメールの自動隔離を完了できませんでした。Thunderbirdで元のフォルダーと隔離先を確認してください。自動で再移動はしません。 $1", [String(error.message || error)]));
        }
        await save();
      }
    } finally {
      automaticQuarantineTasks.delete(record);
      deleting.delete(record.key);
      void drain().catch(report);
    }
  };
  automaticQuarantines = automaticQuarantines.catch(report).then(work);
  void automaticQuarantines.catch(report);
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
  if (!retryContext || retryContext.staging || record.bulkRetryId !== retryContext.id) return;
  retryContext.entries.delete(record.key);
  delete record.bulkRetryId; delete record.bulkRetryBefore;
  batchProgress.completed++;
  if (scanFailed(record)) batchProgress.failed++;
  if (!retryContext.entries.size) { batchProgress.active = false; retryContext = null; }
}

async function prepareBatch(keys, preparationId = crypto.randomUUID(), recover = false) {
  if (typeof preparationId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(preparationId)) throw new Error(t("mail015", "一括操作は重複のない1〜1000件を選択してください。"));
  requestedKeys(keys);
  if (batchProgress?.active) throw new Error(t("mail016", "一括削除の処理中です。"));
  const progress = startBatch("delete", keys.length, "prepare");
  progress.preparationId = preparationId;
  let cancel;
  const context = { id: preparationId, cancelled: false, signal: new Promise(resolve => { cancel = resolve; }) };
  context.cancel = () => { context.cancelled = true; progress.stopRequested = true; cancel(); };
  deletionPreparation = context;
  const check = () => { if (context.cancelled || deletionPreparation !== context) throw new Error("Deletion preparation cancelled"); };
  try {
    if (cancelledPreparations.delete(preparationId)) context.cancel();
    if (context.cancelled) return { ok: true, cancelled: true, targets: [] };
    const allowed = await Promise.race([api.permissions.contains({ permissions: ["messagesDelete"] }), context.signal]);
    check();
    if (!allowed) throw new Error(t("mail017", "完全削除の権限がありません。"));
    const tickets = [], targets = [], failures = [], positions = new Set();
    for (const key of keys) {
      if (progress.stopRequested) return { ok: true, cancelled: true, targets: [] };
      const record = deletable(key);
      if (deleting.has(key)) throw new Error(t("mail018", "削除処理中のメールがあります。"));
      const hash = record.sha256, identity = moveIdentity(record);
      const copy = structuredClone(record);
      let proof;
      try { proof = await Promise.race([verified(copy, null, check), context.signal]); }
      catch (error) {
        check();
        if (!recover || !error.unscannedReason) throw error;
        failures.push({ key, detail: error.message });
        progress.completed++;
        continue;
      }
      check();
      const { message, fingerprint } = proof;
      if (deletable(key).sha256 !== hash || moveIdentity(record) !== identity) throw new Error(t("mail019", "検査結果が変わりました。選び直してください。"));
      refreshQuarantineLocation(record, message); record.session = copy.session;
      const place = position(message);
      if (positions.has(place)) throw new Error(t("mail020", "同じメールを指す履歴が含まれています。重複を外してください。"));
      positions.add(place);
      tickets.push({ key, hash, fingerprint, position: place });
      targets.push({ key, author: message.author || t("mail021", "差出人なし"), subject: message.subject || t("mail022", "件名なし"),
        accountId: message.folder.accountId, folder: message.folder.name || message.folder.path || "", folderInfo: message.folder,
        status: record.status, isCandidate:Boolean(record.candidateOrigin), receiptDifferences:record.candidateOrigin?.differences, signatures: record.signatures || [] });
      progress.completed++;
      if (progress.completed % 25 === 0) await yieldBatch();
    }
    for (const [token, batch] of batchTickets) {
      if (batch.expires < Date.now()) batchTickets.delete(token);
    }
    if (failures.length) return { ok: true, failures };
    if (batchTickets.size >= 10) throw new Error(t("mail023", "未完了の確認が多いため、ほかの確認画面を閉じてやり直してください。"));
    if (progress.stopRequested) return { ok: true, cancelled: true, targets: [] };
    const token = crypto.randomUUID();
    batchTickets.set(token, { tickets, expires: Date.now() + 300000 });
    return { ok: true, token, targets };
  } catch (error) {
    if (context.cancelled) return { ok: true, cancelled: true, targets: [] };
    progress.error = true; progress.failed++;
    progress.completed = Math.min(progress.total, progress.completed + 1);
    throw error;
  } finally {
    if (deletionPreparation === context) deletionPreparation = null;
    cancelledPreparations.delete(preparationId);
    progress.active = false; progress.cancelled = progress.total - progress.completed;
  }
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
  // Capture other saves after a record reservation or removal has settled.
  if (recordStaging) return recordStaging.then(() => save());
  return persistState();
}

function persistState(history = records, overflow = overflowPending, recovery = receiptRecovery, problem = issue) {
  // Take a snapshot now, then serialize storage writes so an older snapshot
  // cannot overwrite a later scan result.
  const snapshot = stateStorage.snapshot({ directMigrationBackup, incrementalMigrationBackup, overflowPending: overflow, overflowReport, issue: problem, receiptRecovery: recovery, lastHealth, lastScan, helperRemoved, installation,
    folderJob: folderScan.snapshot() }, history, folderScan.checkpoints.snapshot(folderScan.job?.id));
  writes = writes.catch(() => {}).then(() => stateStorage.write(snapshot, settings));
  void updateBadge().catch(() => {});
  return writes;
}

function changeSettings(input, expectedSettings) {
  const requested = structuredClone(input);
  const work = async () => {
    const ids = (await api.accounts.list()).map(account => account.id);
    const previous = settings;
    if (expectedSettings !== undefined && expectedSettings !== JSON.stringify(previous))
      throw new Error(t("settingsConflict", "別の画面で設定が変更されました。取り消して最新の設定を読み直してください。"));
    const candidate = validateSettings(requested, ids);
    const quarantine = await validateQuarantine(api, requested.quarantine, ids, previous.quarantine);
    for (const [accountId, config] of Object.entries(quarantine || {})) {
      const old = previous.quarantine?.[accountId];
      if (config.auto) config.activation = old?.auto && old.folderId === config.folderId && old.path === config.path && old.activation ? old.activation : crypto.randomUUID();
    }
    const generations = { ...previous.receiptGenerations };
    const removed = previous.accountIds.filter(id => !candidate.accountIds.includes(id));
    for (const id of removed) generations[id] = crypto.randomUUID();
    const next = { ...candidate, ...(quarantine ? { quarantine } : {}),
      ...(Object.keys(generations).length ? { receiptGenerations: generations } : {}) };
    writes = writes.catch(() => {}).then(async () => {
      if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
      if (batchProgress?.active && ["quarantine", "review"].includes(batchProgress.operation)) throw new Error(t("qBusy", "このメールは処理中です。"));
      // Publish only after persistence succeeds; failed saves have no runtime
      // effects. On startup, queued exclusions are derived from these settings.
      if (settings !== previous) throw new Error(t("settingsConflict", "別の画面で設定が変更されました。取り消して最新の設定を読み直してください。"));
      const changedSource = previous.definitionSource !== next.definitionSource;
      await api.storage.local.set({ settings: next, ...(changedSource ? { lastHealth: null } : {}) });
      if (changedSource) {
        lastHealth = null;
        if (!running) scanConnection.discard();
      }
      settings = next;
      if (removed.length) {
        reconcileIncoming = true;
        localEvents.clear();
      }
      excludePausedAutomatic();
      if (!settings.enabled && !running) scanConnection.discard();
    });
    await writes;
    void automaticIdle.refresh(settings.idleAutomatic).catch(report);
    void updateBadge().catch(report);
    void drain().catch(report);
    return { ok: true, settings: next };
  };
  settingsChanges = settingsChanges.catch(() => {}).then(work);
  return settingsChanges;
}

function restoreRetryState(record, before) {
  for (const name of Object.keys(record)) if (!Object.hasOwn(before, name)) delete record[name];
  Object.assign(record, before);
}

async function reserveRecords(targets, operation) {
  let release;
  recordStaging = new Promise(resolve => { release = resolve; });
  for (const record of targets) deleting.add(record.key);
  try { return await operation(); }
  finally {
    for (const record of targets) deleting.delete(record.key);
    recordStaging = null;
    release();
    void drain().catch(report);
  }
}

function retryRecord(key, checkedLocation = false) {
  const work = async () => {
    if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
    if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
    const record = records.find(item => item.key === key);
    if (!record || deleting.has(record.key) || ["scanning", "queued", "deleted"].includes(record.status)) throw new Error(t("mail074", "この結果は再検査できません。"));
    const before = { ...record };
    await reserveRecords([record], async () => {
      try {
        rememberResult(record);
        if (checkedLocation && record.source === "automatic") record.receiptGeneration ??= null;
        Object.assign(record, { status: "queued", source: "manual", attempts: 0, nextRetry: null, folderJobId: null });
        delete record.unscannedReason;
        await persistState();
      } catch (error) {
        restoreRetryState(record, before);
        await updateBadge().catch(report);
        throw error;
      }
    });
    return { ok: true };
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

function retryMany(keys, checkedLocation = false) {
  const work = async () => {
    if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
    if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
    requestedKeys(keys);
    const targets = keys.map(key => records.find(record => record.key === key));
    if (targets.some(record => !record || deleting.has(record.key) || !canRetry(record))) throw new Error(t("mail075", "再検査できない結果が含まれています。選び直してください。"));
    const progress = startBatch("retry", targets.length, "prepare");
    const before = new Map(targets.map(record => [record, { ...record }]));
    retryContext = { id: progress.id, staging: true, entries: new Map(targets.map(record => [record.key, record])) };
    await reserveRecords(targets, async () => {
      let committed = false;
      try {
        for (const record of targets) {
          rememberResult(record);
          if (checkedLocation && record.source === "automatic") record.receiptGeneration ??= null;
          Object.assign(record, { bulkRetryId: progress.id, bulkRetryBefore: before.get(record), unscannedReason: null,
            status: "queued", source: "manual", attempts: 0, nextRetry: null, folderJobId: null });
        }
        await persistState();
        committed = true;
        if (progress.stopRequested) {
          for (const record of targets) restoreRetryRecord(record);
          progress.cancelled = targets.length;
          await persistState();
          retryContext = null;
          progress.active = false;
        } else {
          retryContext.staging = false;
          progress.phase = "execute";
        }
      } catch (error) {
        if (!committed) for (const record of targets) restoreRetryState(record, before.get(record));
        retryContext = null;
        progress.active = false;
        progress.error = true;
        progress.cancelled = targets.length;
        await updateBadge().catch(report);
        throw error;
      }
    });
    return { ok: true, count: progress.stopRequested ? 0 : targets.length, ...(progress.stopRequested ? { cancelled: true } : {}) };
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

function forgetRecords(token) {
  const work = async () => {
    if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
    if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
    const ticket = historyTickets.get(token); historyTickets.delete(token);
    if (!ticket || ticket.expires < Date.now()) throw new Error(t("mail076", "削除確認が期限切れです。選び直してください。"));
    const targets = ticket.entries.flatMap(entry => {
      const record = records.find(record => record.key === entry.key);
      return record && canForget(record) && !deleting.has(record.key) && JSON.stringify(record) === entry.fingerprint ? [record] : [];
    });
    const keys = new Set(targets.map(record => record.key)), previousBatch = batchProgress;
    await reserveRecords(targets, async () => {
      // Keep the visible history until the candidate snapshot is committed.
      // Deferred saves then capture either the unchanged history on failure,
      // or the removal plus any concurrently added results on success.
      await persistState(records.filter(record => !keys.has(record.key)));
      records = records.filter(record => !keys.has(record.key));
      if (batchProgress === previousBatch) batchProgress = null;
    });
    await updateBadge().catch(report);
    return { ok: true, keys: [...keys], count: keys.size, skipped: ticket.entries.length - keys.size };
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

function toolbarState() {
  return toolbarNotice(installation, api.runtime.getManifest().version, issue || (receiptRecovery ? receiptRecoveryMessage() : ""), records.filter(record => needsAttention(record, settings)).length + (overflowReport?.recent || []).filter(record => needsAttention(record, settings)).length);
}
async function updateBadge() {
  toolbar.update(toolbarState());
}

function moveResultStamp(record) {
  return JSON.stringify([record.sha256, record.status, record.lastAttempt, record.detail, record.signatures, record.advisories, record.unscannedReason]);
}

function notify(record, coalescedMove = false) {
  if (!settings.notifications || !needsAttention(record, settings)) return;
  // A transient failure is actionable only after its scheduled retry fails.
  if (scanFailed(record) && record.nextRetry) return;
  if (record.status === "advisory" && !advisoryNotifies(record)) return;
  const stamp = moveResultStamp(record);
  if (coalescedMove && notifiedMoveResults.get(record) === stamp) return;
  let work = notificationWork.get(record);
  if (!work) { work = { pending: new Map(), latest: null }; notificationWork.set(record, work); }
  // The submission is not yet known to have succeeded. Suppress overlapping
  // identical submissions without treating a failure as a delivered notice.
  if (work.pending.has(stamp)) { work.latest = work.pending.get(stamp); return; }
  const ticket = {};
  work.pending.set(stamp, ticket); work.latest = ticket;
  const current = () => work.latest === ticket && moveResultStamp(record) === stamp;
  const label = LABELS[record.lastAttempt?.status || record.status];
  const options = {
    type: "basic", iconUrl: api.runtime.getURL("icon.svg"),
    title: t("mail211", "ClamAV メール検査：") + (receiptResultLabel(label, (record.candidateOrigin || record.candidateAttempt)?.differences)),
    message: record.permissionFailure && scanFailed(record) ? t("windowsAclFailure", "Windowsのアクセス権のため検査を開始できませんでした。設定の「ClamAVの状態」を確認してください。") : t("mail030", "Thunderbirdの検査結果画面で対象メールを確認してください。")
  };
  // Subjects/senders are deliberately omitted. No caller waits for the OS.
  void (async () => {
    try {
      await api.notifications.create(record.key, options);
      if (current()) notifiedMoveResults.set(record, stamp);
    } catch {
      if (current() && settings.notifications && needsAttention(record, settings)) {
        report(t("mail031", "デスクトップ通知を表示できません。結果画面を確認してください。"));
      }
    } finally { work.pending.delete(stamp); }
  })();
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

class WaitingForIdle extends Error {}

function beforeAutomaticRead() {
  if (!automaticIdle.canStart(settings)) throw new WaitingForIdle();
}

async function rawBytes(messageId, maxBytes = MAX_TRANSFER_BYTES, check = () => {}, beforeRead) {
  check();
  beforeRead?.();
  // Never request decryption: this version must not prompt for keys or store
  // decrypted mail. Encrypted MIME is explicitly marked incomplete by the host.
  const raw = await api.messages.getRaw(messageId, { data_format: "File", decrypt: false });
  check();
  if (!raw || typeof raw.arrayBuffer !== "function") {
    throw new Error(t("mail032", "メールデータをFile形式で取得できませんでした。"));
  }
  if (raw.size === 0) {
    throw Object.assign(new Error(t("scanEmptyRead", "メールの内容を取得できませんでした。")), {
      incomplete: true, unscannedReason: "emptyRead"
    });
  }
  if (raw.size > maxBytes) {
    const error = new Error(t("scanSizeExceeded", "検査上限の$1MiBを超えています。", [maxBytes / 1024 / 1024]));
    error.incomplete = true;
    throw error;
  }
  const buffer = await raw.arrayBuffer();
  check();
  return new Uint8Array(buffer);
}

async function localAccountIds() {
  return new Set((await api.accounts.list(false)).filter(account => account.type === "none").map(account => account.id));
}

function localScanTarget(message) {
  return !message.external && realFolder(message.folder) && !isDraftFolder(message.folder);
}

async function envelopeCandidates(record, check = () => {}, includeLocal = false) {
  const candidates = [];
  if (!record.locator.headerMessageId) return candidates;
  check();
  const first = await api.messages.query({ headerMessageId: record.locator.headerMessageId });
  check();
  let local;
  for await (const message of messagePages(api.messages, first, check)) {
    if (sameEnvelope(message, record.locator)) candidates.push(message);
    else if (includeLocal && localScanTarget(message) &&
        sameEnvelope(message, {...record.locator, accountId:accountOf(message)})) {
      local ??= await localAccountIds();
      check();
      if (local.has(accountOf(message))) candidates.push(message);
    }
    if (candidates.length > 20) throw Object.assign(new Error(t("mail035", "同じ識別情報のメールが多いため、対象を特定できません。")), {unscannedReason:"ambiguousMessage"});
  }
  return candidates;
}

async function locateHistory(key, messageId, expectedPosition, bulk = false) {
  const record = deletable(key);
  const stamp = moveIdentity(record), status = record.status, previousKey = record.candidateScanKey;
  const candidates = await envelopeCandidates(record);
  const current = () => {
    if (deletable(key) !== record || deleting.has(key) || record.status !== status || moveIdentity(record) !== stamp)
      throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
  };
  current();
  if (bulk && !needsAttention(record, settings)) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
  if (messageId !== undefined) {
    if (bulk && candidates.length !== 1) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
    const candidate = candidates.find(item => item.id === messageId && position(item) === expectedPosition);
    if (!candidate) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
    const result = await stageMessage(candidate, "manual", {record, current:() => {
      current();
      if (record.candidateScanKey !== previousKey) throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
    }, position:expectedPosition});
    void drain().catch(report);
    return {ok:true, candidateKey:result.key};
  }
  if (record.sha256 && !record.ambiguousAfterRestart) {
    const matching = [];
    for (const candidate of candidates) {
      if (await sha256(await rawBytes(candidate.id)) === record.sha256) matching.push(candidate);
    }
    if (matching.length === 1 && candidateLocation(record, matching[0])) {
      const work = async () => {
        current();
        const message = await api.messages.get(matching[0].id);
        current();
        if (position(message) !== position(matching[0]) || !sameEnvelope(message, record.locator))
          throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        if (record.session === session && position(message) === position({id:record.messageId, folder:record.locator.folder}))
          return {ok:true, verified:true, folder:message.folder};
        await reserveRecords([record], async () => {
          const copy = structuredClone(record);
          refreshQuarantineLocation(copy, message); copy.session = session;
          await persistState(records.map(item => item === record ? copy : item));
          Object.assign(record, copy);
        });
        return {ok:true, verified:true, folder:message.folder};
      };
      recordChanges = recordChanges.catch(() => {}).then(work);
      return recordChanges;
    }
  }
  if (bulk && candidates.length === 1 && record.candidateScanKey) {
    const previous = records.find(item => item.key === record.candidateScanKey);
    const candidate = candidates[0];
    const samePlace = previous?.candidateScan && previous.locator.folder?.path === candidate.folder?.path &&
      sameEnvelope(candidate, previous.locator);
    if (samePlace && previous.status !== "deleted") {
      const pending = ["queued", "scanning"].includes(previous.status);
      const sameCandidate = pending ? previous.session === session && previous.messageId === candidate.id :
        previous.sha256 && await sha256(await rawBytes(candidate.id)) === previous.sha256;
      current();
      if (sameCandidate && records.includes(previous)) return {ok:true, candidateKey:previous.key, folder:candidate.folder};
    }
  }
  return {ok:true, session, candidates:candidates.map(message => ({id:message.id, position:position(message), folder:message.folder, size:message.size, date:message.date}))};
}

function receiptDifferences(record, message) {
  const differences = [];
  if (record.locator.accountId !== accountOf(message) || record.locator.folder?.path !== message.folder?.path) differences.push("folder");
  if (record.locator.size && message.size && record.locator.size !== message.size) differences.push("size");
  if (record.session === session && record.messageId !== message.id) differences.push("id");
  return differences;
}

function candidateLocation(record, message) {
  return !record.candidateOrigin || (record.session === session ?
    record.messageId === message.id : record.locator.folder?.path === message.folder?.path);
}

async function resolveRecord(record, check = () => {}, beforeRead, read = rawBytes, searchAgain = false, scanning = false) {
  // A persisted Thunderbird numeric ID must never be reused after restart.
  if (!(searchAgain && record.locator.headerMessageId) && record.session === session && Number.isInteger(record.messageId)) {
    try {
      const message = await api.messages.get(record.messageId);
      check();
      const receiptChanged = record.source === "automatic" && !record.sha256 && receiptDifferences(record, message).length > 0;
      const pinned = record.candidateScan && !record.sha256;
      if (sameEnvelope(message, record.locator) && !receiptChanged &&
          (!pinned || record.locator.folder?.path === message.folder?.path)) return message;
    } catch { check(); /* Moved/deleted messages are resolved below. */ }
  }
  const unresolved = (reason, detail) => Object.assign(new Error(detail), { unscannedReason: reason });
  if (scanning && record.copyCandidate && record.session !== session && !record.sha256 && !record.lastResult) {
    // Recover only the outstanding inspection, within its selected folder.
    // A same-folder pair without a digest still cannot be distinguished.
    const matches = (await envelopeCandidates(record, check)).filter(item =>
      !item.external && realFolder(item.folder) && item.folder.path === record.locator.folder?.path &&
      (!record.locator.size || !item.size || item.size === record.locator.size));
    if (matches.length === 1) {
      record.messageId = matches[0].id;
      record.session = session;
      record.locator = locator(matches[0]);
      return matches[0];
    }
  }
  if ((record.candidateScan || record.candidateOrigin) && !record.sha256) throw unresolved("unverifiedLocation", t("incomingTargetMoved", "候補のメールと受付時の位置が異なり、同じメールであることを確認できません。"));
  if (record.ambiguousAfterRestart || incomingQueue.entries.get(record.key)?.ambiguousAfterRestart) {
    throw unresolved("ambiguousMessage", t("incomingKnownCopies", "同じアカウントで同じ識別情報を持つメールを複数受け付けたため、再起動後に元のメールを区別できません。"));
  }
  if (!record.locator.headerMessageId) {
    throw unresolved("missingIdentifier", t("mail034", "対象を再特定できません。Thunderbirdで選択して再検査してください。"));
  }
  const candidates = await envelopeCandidates(record, check, scanning && record.source === "automatic" && !record.sha256 && !record.lastResult);
  const matches = [];
  for (const candidate of candidates) {
    if (!record.sha256 || await sha256(await read(candidate.id, MAX_TRANSFER_BYTES, check, beforeRead)) === record.sha256) {
      matches.push(candidate);
    }
  }
  check();
  if (matches.length !== 1) {
    if (!matches.length) throw unresolved("messageMissing", t("incomingTargetMissing", "受付したメールを見つけられません。移動または削除された可能性があります。"));
    throw unresolved("ambiguousMessage", t("incomingTargetAmbiguous", "一致するメールが複数あるため、対象を特定できません。"));
  }
  const differences = receiptDifferences(record, matches[0]);
  if (!candidateLocation(record, matches[0]) ||
      ((record.source === "automatic" || Object.hasOwn(record, "receiptGeneration")) && !record.sha256 &&
       (differences.length || record.retryLegacyCandidate || record.candidateAttempt))) {
    throw Object.assign(unresolved("unverifiedLocation", t("incomingTargetMoved", "候補のメールと受付時の位置が異なり、同じメールであることを確認できません。")),
      {candidate:matches[0], differences});
  }
  record.messageId = matches[0].id;
  record.session = session;
  record.locator = locator(matches[0]);
  return matches[0];
}

// Mixed special-use folders may also receive real mail; keep scanning those.
const isDraftFolder = folder => Array.isArray(folder?.specialUse) && folder.specialUse.includes("drafts") &&
  folder.specialUse.every(use => use === "drafts");

// Only an initial automatic failure with no verdict or human action may be
// redirected without a digest. Existing verdicts still require body matching.
function canRecoverMovedInput(record) {
  return record.source === "automatic" && record.status === "error" && record.attempts === 1 && Boolean(record.nextRetry) &&
    !record.sha256 && !record.lastResult && !record.lastAttempt && !record.review && !record.reviewBeforeScan &&
    !record.quarantine && !record.bulkRetryId && !record.folderJobId;
}

function recoverMovedInput(record, expectedPosition) {
  const work = async () => {
    if (!records.includes(record) || deleting.has(record.key) || !canRecoverMovedInput(record) ||
        position({ id: record.messageId, folder: record.locator.folder }) !== expectedPosition ||
        maintenanceActive() || helperRemoved || !settings.enabled || !settings.accountIds.includes(receiptAccount(record))) return;
    const duplicates = records.filter(other => other !== record && other.session === session && other.messageId === record.messageId &&
      JSON.stringify(other.locator) === JSON.stringify(record.locator));
    const duplicate = duplicates.length === 1 ? duplicates[0] : null;
    const keepDestination = duplicate && duplicate.source === "automatic" && !deleting.has(duplicate.key) &&
      !duplicate.review && !duplicate.reviewBeforeScan && !duplicate.quarantine && !duplicate.bulkRetryId &&
      !duplicate.lastResult && !duplicate.lastAttempt && duplicate.status !== "deleted" &&
      (["queued", "scanning"].includes(duplicate.status) || Boolean(duplicate.sha256));
    await reserveRecords([record, ...(keepDestination ? [duplicate] : [])], async () => {
      if (keepDestination) {
        // There was no origin verdict to transfer. Keep the independently
        // scanned/pending destination, never discard a human decision.
        await persistState(records.filter(item => item !== record));
        records = records.filter(item => item !== record);
      } else {
        const candidate = { ...record, status: "queued", nextRetry: null };
        await persistState(records.map(item => item === record ? candidate : item));
        Object.assign(record, candidate);
      }
    });
    await updateBadge().catch(report);
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

// A unique envelope match permits inspecting its bytes. It does not transfer
// the original verdict, review, or quarantine intent to a different message.
async function readReceiptCandidate(record, error, maxBytes, check, beforeRead) {
  const candidate = error.candidate;
  const expectedPosition = position(candidate), expectedSize = candidate.size;
  const verifyPosition = async () => {
    let current;
    try { current = await api.messages.get(candidate.id); }
    catch {
      check();
      throw Object.assign(new Error(t("incomingTargetMissing", "受付したメールを見つけられません。移動または削除された可能性があります。")), {unscannedReason:"messageMissing"});
    }
    check();
    if (current.headersOnly) throw new Error(t("mail043", "ヘッダーのみ取得されたメールです。本文をダウンロードして再検査してください。"));
    if (position(current) !== expectedPosition || !sameEnvelope(current, {...record.locator, accountId:accountOf(candidate)}) ||
        (expectedSize && current.size && expectedSize !== current.size))
      throw new Error(t("candidateChanged", "読み取り中に候補が移動または変更されました。"));
  };
  const origin = {locator:record.locator, differences:error.differences.length ? error.differences :
    record.candidateAttempt?.differences || ["previous"]};
  record.candidateAttempt = origin;
  if (candidate.headersOnly) throw new Error(t("mail043", "ヘッダーのみ取得されたメールです。本文をダウンロードして再検査してください。"));
  await verifyPosition();
  const bytes = await rawBytes(candidate.id, maxBytes, check, beforeRead);
  const digest = await sha256(bytes);
  check();
  await verifyPosition();
  check();
  // Publish the target and its digest together, only after reading that target.
  if (accountOf(candidate) !== record.locator.accountId) record.receivedAccountId ??= record.locator.accountId;
  record.candidateOrigin = origin;
  delete record.candidateAttempt;
  record.quarantineIntent = null;
  record.session = session;
  refreshQuarantineLocation(record, candidate);
  record.sha256 = digest;
  return {message:candidate, bytes, digest};
}

async function readScanInput(record, maxBytes, check, beforeRead) {
  for (let retry = 0; ; retry++) {
    check();
    const revision = moveRevisions.get(record) || 0;
    const before = moveLocationStamp(record);
    const lookup = { ...record };
    try {
      // resolveRecord may reconstruct IDs after restart. Its late completion
      // must never modify the live history belonging to another attempt.
      const message = await resolveRecord(lookup, check, beforeRead, rawBytes, Boolean(record.nextRetry), true);
      check();
      if (before === moveLocationStamp(record) && revision === (moveRevisions.get(record) || 0)) {
        record.messageId = lookup.messageId; record.session = lookup.session; record.locator = lookup.locator;
      }
      if (message.headersOnly) throw new Error(t("mail043", "ヘッダーのみ取得されたメールです。本文をダウンロードして再検査してください。"));
      const bytes = await rawBytes(message.id, maxBytes, check, beforeRead);
      check();
      return { message, bytes };
    } catch (error) {
      check();
      if (error.candidate && record.source === "automatic" && !record.sha256 && !record.candidateOrigin &&
          !record.candidateScan && !record.lastResult && !record.reviewBeforeScan && !record.quarantine &&
          !error.candidate.external && realFolder(error.candidate.folder) && !isDraftFolder(error.candidate.folder) &&
          before === moveLocationStamp(record) && revision === (moveRevisions.get(record) || 0)) {
        const checkCandidate = () => {
          check();
          if (before !== moveLocationStamp(record) || revision !== (moveRevisions.get(record) || 0))
            throw new Error(t("candidateChanged", "読み取り中に候補が移動または変更されました。"));
        };
        return await readReceiptCandidate(record, error, maxBytes, checkCandidate, beforeRead);
      }
      // Explicit moves may redirect retrieval, within the same overall deadline.
      if (error.incomplete || retry >= 2 || revision === (moveRevisions.get(record) || 0)) throw error;
    }
  }
}

async function prepareScanInput(record, maxBytes) {
  let active = true, timer, inputDigest = null;
  const expired = () => new Error(t("scanInputTimeout", "メールの特定・本文の取得または照合が60秒以内に完了しませんでした。時間をおいて再検査してください。"));
  const check = () => { if (!active) throw expired(); };
  const beforeRead = record.source === "automatic" ? beforeAutomaticRead : undefined;
  const work = async () => {
    const { message, bytes, digest:candidateDigest } = await readScanInput(record, maxBytes, check, beforeRead);
    const digest = candidateDigest || await sha256(bytes);
    check();
    inputDigest = digest;
    record.sha256 = digest;
    // Input redirected by a move must still match the bytes to be inspected.
    let current = message;
    for (let attempt = 0; position(current) !== position({ id: record.messageId, folder: record.locator.folder }); attempt++) {
      if (attempt >= 3) throw new Error(t("mail036", "対象メールが存在しないか、複数候補があり特定できません。選択して再検査してください。"));
      current = await api.messages.get(record.messageId);
      check();
      if (!sameEnvelope(current, record.locator) || await sha256(await rawBytes(current.id, maxBytes, check, beforeRead)) !== digest) {
        check();
        throw new Error(t("mail036", "対象メールが存在しないか、複数候補があり特定できません。選択して再検査してください。"));
      }
      check();
    }
    check();
    refreshQuarantineLocation(record, current);
    delete record.candidateAttempt;
    return { bytes, digest };
  };
  try {
    const deadline = new Promise((resolve, reject) => {
      timer = inputTimers.set(() => { active = false; reject(expired()); }, SCAN_INPUT_TIMEOUT_MS);
    });
    return await Promise.race([work(), deadline]);
  } catch (error) {
    if (error instanceof WaitingForIdle) throw error;
    const failure = new Error(error?.message || String(error), { cause: error });
    if (error?.incomplete) failure.incomplete = true;
    if (error?.unscannedReason) failure.unscannedReason = error.unscannedReason;
    if (inputDigest) failure.scanInputDigest = inputDigest;
    throw failure;
  } finally { active = false; inputTimers.clear(timer); }
}

function quarantineHistory() {
  return [...new Set([...records, ...(overflowReport?.recent || []), ...(overflowPending ? [overflowPending] : []), ...automaticQuarantineTasks])];
}
function pendingQuarantineCheck(record) {
  return record?.quarantineCheckPending === true && record.source === "automatic" && record.status === "queued" &&
    !deleting.has(record.key) && settings.enabled && settings.accountIds.includes(receiptAccount(record));
}

// The queued locator is durable before body I/O. Only this independent worker
// waits for quarantine identity proofs; admission, manual work and drain do not.
async function checkQuarantineReceipts() {
  if (checkingQuarantineReceipts || maintenanceActive() || helperRemoved || !automaticIdle.canStart(settings)) return;
  checkingQuarantineReceipts = true;
  const attempted = new Set();
  try {
    while (!maintenanceActive() && !helperRemoved && automaticIdle.canStart(settings)) {
      const record = [...records, ...(overflowPending ? [overflowPending] : [])].find(item =>
        pendingQuarantineCheck(item) && !attempted.has(item));
      if (!record) break;
      attempted.add(record);
      const identity = moveIdentity(record);
      let message, digest = null, known = false;
      try {
        const proof = await quarantineDeadline(async check => {
          const copy = structuredClone(record);
          const message = await resolveRecord(copy, check, beforeAutomaticRead);
          check();
          let digest = null;
          const known = await inQuarantine(message, settings, quarantineHistory(), { session, digestOf: async message => {
            const hash = await sha256(await rawBytes(message.id, MAX_TRANSFER_BYTES, check, beforeAutomaticRead));
            check(); digest = hash; return hash;
          } });
          check();
          const current = await resolveRecord(structuredClone(record), check, beforeAutomaticRead);
          check();
          return { message: current, digest, known: known && position(current) === position(message) };
        }, QUARANTINE_RECEIPT_TIMEOUT_MS);
        ({ message, digest, known } = proof);
      } catch (error) {
        if (error instanceof WaitingForIdle) break;
        // Timeout or uncertain identity falls back to ordinary inspection.
      }
      const commit = async () => {
        if ((!records.includes(record) && overflowPending !== record) || !pendingQuarantineCheck(record) ||
            moveIdentity(record) !== identity || maintenanceActive() || helperRemoved) return;
        // The supporting history may have been removed/moved while I/O waited.
        // Re-evaluate using only the already-read digest: no body I/O in this gate.
        const currentReceipt = incomingQueue.entries.get(record.key);
        const suppress = (currentReceipt?.session !== session || currentReceipt.messageId === record.messageId) && known && message && quarantineCandidates(message, quarantineHistory()).some(item =>
          item.session === session && item.messageId === message.id || digest && item.sha256 === digest);
        await reserveRecords([record], async () => {
          if (suppress) {
            await persistState(records.filter(item => item !== record), overflowPending === record ? null : overflowPending);
            // Settings writes have their own queue and may finish during ours.
            // Keep the excluded receipt if its account was disabled meanwhile.
            if (!settings.enabled || !settings.accountIds.includes(receiptAccount(record))) {
              excludePausedAutomatic();
              await persistState();
            } else {
              records = records.filter(item => item !== record);
              if (overflowPending === record) overflowPending = null;
              if (incomingQueue.entries.has(record.key)) await incomingQueue.finish(record.key);
            }
          } else {
            const candidate = { ...record, detail: t("mail038", "検査を待っています。") };
            delete candidate.quarantineCheckPending;
            const receipt = incomingQueue.entries.get(record.key);
            if (receipt?.session === session && receipt.messageId !== record.messageId) {
              // A unique, explicit move may have updated the receipt while the
              // old quarantine proof was waiting. Scan the new location.
              candidate.locator = receipt.locator;
              candidate.messageId = receipt.messageId;
              candidate.session = session;
            } else if (message && sameEnvelope(message, record.locator)) {
              candidate.locator = locator(message); candidate.messageId = message.id; candidate.session = session;
            }
            await persistState(records.map(item => item === record ? candidate : item), overflowPending === record ? candidate : overflowPending);
            Object.assign(record, candidate);
            delete record.quarantineCheckPending;
            excludePausedAutomatic();
            if (record.status !== "queued") await persistState();
          }
        });
        wakeOverflow();
        return true;
      };
      recordChanges = recordChanges.catch(() => {}).then(commit);
      const committed = await recordChanges.catch(error => {
        const detail = error instanceof Error ? error.message : String(error);
        quarantineCheckFailures.set(record, detail);
        report(error);
        return false; // A failed save retains the queued proof.
      });
      if (committed && quarantineCheckFailures.has(record)) {
        const previous = quarantineCheckFailures.get(record);
        quarantineCheckFailures.delete(record);
        if (issue === previous) { issue = ""; await save().catch(report); }
      }
    }
  } finally { checkingQuarantineReceipts = false; }
}

// Admission shares the same commit gate as retries and history changes.
// Overflow waits happen outside the gate so the scanner can free its slot.
function stageMessage(message, source, recovery = null, receivedFolder = null) {
  const work = async () => {
    if (recovery) {
      message = await api.messages.get(message.id);
      recovery.current();
      if (position(message) !== recovery.position || !sameEnvelope(message, recovery.record.locator))
        throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
    }
    let receivedAccountId = accountOf(message);
    let quarantineCheckPending = false;
    if (source === "automatic") {
      if (!settings.enabled || isDraftFolder(message.folder)) return {};
      const event = recentLocalEvent(message);
      if (event?.origin) {
        receivedAccountId = event.origin;
        message = event.target || message;
      } else if (!settings.accountIds.includes(receivedAccountId)) {
        if (!localScanTarget(message) || !(await localAccountIds()).has(receivedAccountId)) return {};
        if (!settings.accountIds.includes(receivedFolder?.accountId)) {
          rememberLocalEvent(message, {arrival:true});
          return {};
        }
        receivedAccountId = receivedFolder.accountId;
      }
      if (!settings.enabled || !settings.accountIds.includes(receivedAccountId)) return {};
      const candidates = quarantineCandidates(message, quarantineHistory());
      if (candidates.some(record => record.session === session && record.messageId === message.id)) return {};
      quarantineCheckPending = candidates.length > 0;
      if ((overflowReport?.recent || []).some(record => record.session === session && record.messageId === message.id)) return {};
    } else {
      if (maintenanceActive() || helperRemoved) throw new Error(t("mail005", "補助プログラムの管理が完了してから操作してください。"));
      if (batchProgress?.active) throw new Error(t("bulkBusy", "一括操作の処理中です。"));
    }
    const receipt = incomingQueue.find(session, message.id);
    if (source === "automatic" && receipt) return {};
    const existing = !recovery && [...records, ...(overflowPending ? [overflowPending] : []), ...automaticQuarantineTasks].find(record => record.session === session && record.messageId === message.id);
    if (existing && source === "automatic") return {};
    if (existing && (existing === overflowPending || deleting.has(existing.key) || ["deleted", "queued", "scanning"].includes(existing.status))) return {};
    if (source === "automatic") {
      const accountId = accountOf(message);
      const config = receivedAccountId === accountId && settings.quarantine?.[accountId];
      const receiptGeneration = settings.receiptGenerations?.[receivedAccountId] || null;
      await incomingQueue.accept({
        key: crypto.randomUUID(), createdAt: new Date().toISOString(),
        messageId: message.id, session, locator: locator(message),
        receiptGeneration, ...(receivedAccountId !== accountId ? {receivedAccountId} : {}),
        ...(quarantineCheckPending ? { quarantineCheckPending: true } : {}),
        ...(config?.auto ? { quarantineIntent: {
          folderId: config.folderId, path: config.path, activation: config.activation
        } } : {})
      });
      if (receiptGeneration !== (settings.receiptGenerations?.[receivedAccountId] || null)) reconcileIncoming = true;
      for (const receipt of pendingReceipts) {
        if (receipt.current?.id === message.id) receipt.current = null;
      }
      return {};
    }
    const evicted = !existing && records.length >= MAX_RECORDS ? records.find(record =>
      record !== recovery?.record && ["clean", "deleted"].includes(record.status) && !deleting.has(record.key)) : null;
    const overflow = !existing && records.length >= MAX_RECORDS && !evicted;
    if (overflow && recovery) throw new Error(t("locateFull", "候補の検査結果を保存する空きがありません。不要な履歴を消去してください。"));
    if (overflow && (overflowPending || automaticReceipts || incomingQueue.entries.size && automaticIdle.canStart(settings))) return { retry: true, wait: new Promise(resolve => overflowWaiters.add(resolve)) };
    const candidate = existing ? { ...existing } : { key: (!recovery && receipt?.key) || crypto.randomUUID(), createdAt: receipt?.createdAt || new Date().toISOString() };
    rememberResult(candidate);
    Object.assign(candidate, { messageId: message.id, session, locator: locator(message), source,
      quarantineIntent: null, unscannedReason: null, status: "queued", detail: t("mail038", "検査を待っています。"), signatures: [],
      sha256: null, engine: null, attempts: 0, nextRetry: null, folderJobId: null, updatedAt: new Date().toISOString() });
    delete candidate.quarantineCheckPending;
    let wait;
    await reserveRecords([existing, evicted, recovery?.record].filter(Boolean), async () => {
      const history = existing ? records.map(record => record === existing ? candidate : record) :
        overflow ? records : [...records.filter(record => record !== evicted), candidate];
      if (recovery) {
        candidate.candidateScan = true;
        const origin = {...recovery.record, candidateScanKey:candidate.key};
        await persistState(history.map(item => item === recovery.record ? origin : item), overflowPending);
        recovery.record.candidateScanKey = candidate.key;
      } else await persistState(history, overflow ? candidate : overflowPending);
      if (existing) Object.assign(existing, candidate);
      else if (overflow) {
        overflowPending = candidate;
        wait = new Promise(resolve => overflowWaiters.add(resolve));
      } else {
        if (evicted) records = records.filter(record => record !== evicted);
        records.push(candidate);
      }
    });
    await updateBadge().catch(report);
    for (const receipt of pendingReceipts) {
      if (receipt.current?.id === message.id) receipt.current = null;
    }
    return { wait, key:candidate.key };
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

function receiptRecoveryMessage() {
  return t("receiptRecoveryHint", "新着メールの受付が上限に達し、未検査のメールが残っている可能性があります。自動検査を有効にしていたアカウントの受信先・振り分け先フォルダーを「検査」タブから検査してください。この案内は、再検査を終えてから閉じてください。");
}
async function saveReceiptRecovery() {
  if (savingReceiptRecovery || !receiptRecoveryDirty) return;
  savingReceiptRecovery = true;
  const token = receiptRecovery?.token;
  try {
    await save();
    receiptRecoveryDirty = receiptRecovery?.token !== token;
  } catch (error) { report(error); }
  finally { savingReceiptRecovery = false; }
}
function deferReceipt(page, folder) {
  const folders = [...(receiptRecovery?.folders || [])];
  if (folder?.accountId && folder.path && settings.accountIds.includes(folder.accountId) &&
      folders.length < 32 && !folders.some(item => item.accountId === folder.accountId && item.path === folder.path)) {
    folders.push({ accountId: folder.accountId, path: folder.path, name: folder.name, id: folder.id });
  }
  receiptRecovery = { token: crypto.randomUUID(), folders };
  if (page?.id && api.messages.abortList) void api.messages.abortList(page.id).catch(report);
  // One bounded marker replaces excess headers, never a successful verdict.
  report(receiptRecoveryMessage());
  receiptRecoveryDirty = true;
  void saveReceiptRecovery();
}

// Retain the current page after an IO failure, but bound active and failed
// notifications together. Excess lists require an explicit folder reinspection.
function receiptPages(first, receipt) {
  let page = first, offset = 0;
  return { async next() {
    while (page) {
      if (offset < page.messages.length) return { value: page.messages[offset++], done: false };
      const id = page.id;
      page = null;
      receiptBudget.releasePage(receipt);
      if (!id) break;
      // Keep the cursor on rejection so the next attempt can retry it.
      page = { id, messages: [] };
      const next = await api.messages.continueList(id);
      if (!receiptBudget.page(receipt, next)) { deferReceipt(next, receipt.folder); page = null; break; }
      page = next; offset = 0;
    }
    return { done: true };
  } };
}

async function recoverReceipts() {
  if (recoveringReceipts) return;
  recoveringReceipts = true;
  try {
    // Snapshot once: failures wait for the next tick instead of spinning.
    const waiting = [...pendingReceipts].filter(item => !item.retryQueued);
    for (let offset = 0; offset < waiting.length; offset += 4) {
      if (maintenanceActive() || helperRemoved) break;
      for (const receipt of waiting.slice(offset, offset + 4)) void enqueueReceipt(receipt).catch(report);
      if (offset + 4 < waiting.length) await new Promise(resolve => setTimeout(resolve, 0));
    }
  } finally { recoveringReceipts = false; }
}

function enqueueReceipt(receipt) {
  if (receipt.retryQueued) return receipt.work;
  receipt.retryQueued = true;
  const work = async () => {
    try {
      while (true) {
        if (!receipt.current) {
          const next = await receipt.iterator.next();
          if (next.done) break;
          receipt.current = next.value;
        }
        const message = receipt.current;
        if (!message.external && message.folder) {
          automaticReceipts++;
          try {
            await stageMessage(message, "automatic", null, receipt.folder);
            void drain().catch(report);
          } finally { automaticReceipts--; wakeOverflow(); }
        }
        receipt.current = null;
      }
      pendingReceipts.delete(receipt);
      receiptBudget.delete(receipt);
      if (!pendingReceipts.size && receiptIssue) {
        if (issue === receiptIssue) issue = "";
        receiptIssue = null;
        await save().catch(report);
      }
    } catch (error) {
      pendingReceipts.delete(receipt);
      pendingReceipts.add(receipt);
      receiptIssue = t("incomingReceiptPending", "新着メールの受付を保留しています。一覧取得または保存の復旧後に再開します。未保存の受付を保持するため、復旧するまでThunderbirdを終了しないでください。 $1", [String(error.message || error)]);
      if (receipt.folder?.accountId && receipt.folder.path) {
        receiptIssue += " " + t("incomingRecoveryFolders", "受付できなかった通知のフォルダー：$1", [
          [receipt.folder.accountId, receipt.folder.path].join(" / ")
        ]);
      }
      report(receiptIssue);
    } finally { receipt.retryQueued = false; wakeOverflow(); }
  };
  // Each notification owns its page wait. Only durable admission is serialized.
  receipt.work = work();
  return receipt.work;
}

function enqueue(first, source, folder) {
  if (source === "automatic") {
    const receipt = { current: null, folder };
    if (!receiptBudget.page(receipt, first)) { deferReceipt(first, folder); return Promise.resolve(); }
    receipt.iterator = receiptPages(first, receipt);
    return enqueueReceipt(receipt);
  }
  const work = async () => {
    for await (const message of messagePages(api.messages, first)) {
      if (message.external || !message.folder) continue;
      let outcome;
      do { outcome = await stageMessage(message, source); if (outcome.wait) await outcome.wait; } while (outcome.retry);
    }
    // Reservations are already durable; a trailing refresh failure is not a
    // rejection of the accepted selection.
    await save().catch(report);
  };
  // A retained failed receipt does not hold priority until its next attempt.
  manualMutations = manualMutations.catch(() => {}).then(work);
  return manualMutations;
}

// Caller serializes slot changes with recordChanges.
async function stageIncomingCandidate(next) {
  const candidate = { ...structuredClone(next), receiptGeneration: next.receiptGeneration || null, source: "automatic", status: "queued", attempts: 0,
    updatedAt: next.createdAt, signatures: [], sha256: null, nextRetry: null,
    detail: next.quarantineCheckPending ? t("qReceiptChecking", "隔離済みのメールか確認するため、検査を保留しています。") :
      t("mail038", "検査を待っています。") };
  delete candidate.sequence;
  excludePausedAutomatic([candidate]);
  if (candidate.status === "queued" && !automaticIdle.canStart(settings)) return false;
  const evicted = records.length >= MAX_RECORDS && records.find(record =>
    ["clean", "deleted"].includes(record.status) && !deleting.has(record.key));
  const overflow = records.length >= MAX_RECORDS && !evicted;
  if (overflow && overflowPending) return false;
  await reserveRecords(evicted ? [evicted] : [], async () => {
    if (overflow) {
      await persistState(records, candidate);
      overflowPending = candidate;
    } else {
      const history = [...records.filter(record => record !== evicted), candidate];
      await persistState(history);
      records = records.filter(record => record !== evicted);
      records.push(candidate);
    }
    excludePausedAutomatic([candidate]);
    if (candidate.status !== "queued") await persistState();
  });
  return true;
}

// Commit the same receipt key to the scanner's durable work slot before
// retiring the intake entry. Restart can reconcile either side of this handoff.
function promoteIncoming(beforeSequence = Infinity) {
  const work = async () => {
    const slots = new Map(records.map(record => [record.key, record]));
    if (overflowPending) slots.set(overflowPending.key, overflowPending);
    let next;
    for (const entry of incomingQueue.entries.values()) {
      if (entry.sequence >= beforeSequence) break;
      const slot = slots.get(entry.key);
      if (!slot) {
        if (!automaticIdle.canStart(settings) && settings.accountIds.includes(receiptAccount(entry)) &&
            (entry.receiptGeneration || null) === (settings.receiptGenerations?.[receiptAccount(entry)] || null)) continue;
        next = entry; break;
      }
      if (!["queued", "scanning"].includes(slot.status)) {
        // A durable result and its receipt may coexist after an interruption.
        await persistState();
        await incomingQueue.finish(entry.key);
        wakeOverflow();
        return true;
      }
    }
    if (!next) { reconcileIncoming = false; return false; }
    try {
      const staged = await stageIncomingCandidate(next);
      if (staged && incomingStorageIssue?.key === next.key) {
        if (issue === incomingStorageIssue.detail) { issue = ""; await persistState(); }
        incomingStorageIssue = null;
      }
      return staged;
    } catch (error) {
      incomingStorageIssue = {key:next.key, detail:error.message || String(error)};
      throw error;
    }
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

// Candidates are independent work items. Persist the entire set with the parent
// so a restart cannot turn a partial handoff into a completed inspection.
function canFindCopies(record) {
  return record.source === "automatic" && record.status === "incomplete" &&
    record.unscannedReason === "ambiguousMessage" && !record.copyLookupDone &&
    !record.candidateScan && !record.review && !record.sha256 && !record.lastResult &&
    !record.lastAttempt && !deleting.has(record.key) && settings.accountIds.includes(receiptAccount(record)) &&
    (record.receiptGeneration || null) === (settings.receiptGenerations?.[receiptAccount(record)] || null);
}

async function scanCopies(record, expected = null) {
  const automatic = expected === null;
  const changed = () => new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
  const timeout = t("scanInputTimeout", "メールの特定・本文の取得または照合が60秒以内に完了しませんでした。時間をおいて再検査してください。");
  const limit = automatic ? 3 : 20;
  const previousChecks = record.candidateChecks;
  const candidates = await quarantineDeadline(async check => {
    const found = await envelopeCandidates(record, check, automatic);
    if (!automatic && (found.length !== expected.length || !found.every(item => expected.includes(position(item))))) throw changed();
    if (found.length <= limit) {
      for (const item of found) {
        if (item.external || !realFolder(item.folder) || automatic && isDraftFolder(item.folder)) throw changed();
        const current = await api.messages.get(item.id);
        check();
        if (!sameEnvelope(current, {...record.locator, accountId:accountOf(item)}) || position(current) !== position(item)) throw changed();
      }
    }
    return found;
  }, SCAN_INPUT_TIMEOUT_MS, timeout);
  const work = async () => {
    if (!records.includes(record) || deleting.has(record.key) || record.status !== "incomplete" ||
        record.unscannedReason !== "ambiguousMessage" || record.candidateChecks !== previousChecks ||
        record.review || maintenanceActive() || helperRemoved || batchProgress?.active ||
        (automatic && (!canFindCopies(record) || !automaticIdle.canStart(settings)))) return false;
    const children = [], links = [];
    if (candidates.length <= limit) {
      for (const candidate of candidates) {
        const existing = records.find(item => item.candidateScan && item.session === session &&
          item.messageId === candidate.id && item.status === "queued" && !deleting.has(item.key) &&
          sameEnvelope(candidate, item.locator) && item.locator.folder?.path === candidate.folder.path);
        const child = existing || {key:crypto.randomUUID(), createdAt:new Date().toISOString(),
          updatedAt:new Date().toISOString(), source:automatic ? "automatic" : "manual",
          receiptGeneration:settings.receiptGenerations?.[receiptAccount(record)] || null,
          ...(automatic ? {receivedAccountId:receiptAccount(record)} : {}),
          candidateScan:true, copyCandidate:true, session, messageId:candidate.id, locator:locator(candidate),
          status:"queued", attempts:0, nextRetry:null, signatures:[], sha256:null,
          detail:t("mail038", "検査を待っています。")};
        if (!existing) children.push(child);
        links.push({key:child.key, folder:candidate.folder, status:"queued"});
      }
    }
    const required = Math.max(0, records.length + children.length - MAX_RECORDS);
    const evicted = records.filter(item => ["clean", "deleted"].includes(item.status) && !deleting.has(item.key)).slice(0, required);
    if (evicted.length !== required) throw new Error(t("locateFull", "候補の検査結果を保存する空きがありません。不要な履歴を消去してください。"));
    const patch = {copyLookupDone:true, candidateChecks:links};
    if (!candidates.length) Object.assign(patch, {unscannedReason:"messageMissing",
      detail:t("incomingTargetMissing", "受付したメールを見つけられません。移動または削除された可能性があります。")});
    const parents = automatic ? records.filter(item => item === record || canFindCopies(item) &&
      sameEnvelope(record.locator, item.locator)) : [record];
    const parentSet = new Set(parents);
    await reserveRecords([...parents, ...evicted], async () => {
      const kept = records.filter(item => !evicted.includes(item));
      await persistState([...kept.map(item => parentSet.has(item) ? {...item,...patch} : item), ...children]);
      for (const parent of parents) Object.assign(parent, structuredClone(patch));
      records = [...records.filter(item => !evicted.includes(item)), ...children];
    });
    if (automatic && !links.length) notify(record);
    await updateBadge().catch(report);
    return true;
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  return recordChanges;
}

function legacyCandidatePending(item) {
  return item.source === "automatic" && item.status === "incomplete" && item.unscannedReason === "unverifiedLocation" &&
    !item.sha256 && !item.review && !item.reviewBeforeScan && !item.quarantine && !item.lastResult && !item.lastAttempt &&
    !item.candidateScanKey && !item.retryLegacyCandidate && !item.candidateOrigin && !item.candidateAttempt &&
    !deleting.has(item.key) && settings.enabled && settings.accountIds.includes(receiptAccount(item)) &&
    (item.receiptGeneration || null) === (settings.receiptGenerations?.[receiptAccount(item)] || null);
}

async function drain() {
  void checkQuarantineReceipts().catch(report);
  if (running || recordStaging || maintenanceActive() || helperRemoved || batchProgress?.active && ["quarantine", "review"].includes(batchProgress.operation)) return;
  running = true;
  let client, connection, engine, configurable = false, completed = false;
  try {
    while (true) {
      if (recordStaging) break;
      if (overflowPending && !["queued", "scanning"].includes(overflowPending.status)) {
        if (incomingQueue.entries.has(overflowPending.key)) {
          await persistState();
          await incomingQueue.finish(overflowPending.key);
        }
        notify(overflowPending);
        await finishOverflow(overflowPending);
      }
      // Folder work is fed one at a time, after fresh mail and manual work.
      let record = null, earliest = Infinity;
      const idle = automaticIdle.canStart(settings);
      if (idle && settings.enabled) {
        for (const item of overflowPending ? [...records, overflowPending] : records) {
          if (item.status !== "queued" || item.source !== "automatic" || item.quarantineCheckPending || item.nextRetry > Date.now() ||
              deleting.has(item.key) || !settings.accountIds.includes(receiptAccount(item))) continue;
          const order = incomingQueue.entries.get(item.key)?.sequence ?? 0;
          if (order < earliest) { record = item; earliest = order; }
        }
      }
      const oldestReceipt = incomingQueue.entries.values().next().value;
      if (oldestReceipt && oldestReceipt.sequence < earliest &&
          (idle || reconcileIncoming || !settings.accountIds.includes(receiptAccount(oldestReceipt))) &&
          await promoteIncoming(earliest)) {
        void checkQuarantineReceipts().catch(report);
        continue;
      }
      record ||= records.find(item => !deleting.has(item.key) && item.status === "queued" && item.source === "manual") ||
        (overflowPending?.status === "queued" && overflowPending.source === "manual" ? overflowPending : null);
      if (!record && folderScan.available()) {
        if (records.length >= MAX_RECORDS) {
          if (!reserveHistory()) {
            await folderScan.finish("blocked", t("mail040", "検出・未検査・失敗などの履歴で上限1000件に達したため停止しました。履歴を確認・整理し、改めて開始してください。"));
            continue;
          }
        }
        const message = folderScan.take();
        if (message) {
          record = { key: crypto.randomUUID(), createdAt: new Date().toISOString(),
            messageId: message.id, session, locator: locator(message), source: "folder",
            status: "queued", detail: t("mail041", "フォルダー検査を待っています。"), signatures: [],
            sha256: null, engine: null, attempts: 0, nextRetry: null, folderJobId: folderScan.job.id,
            updatedAt: new Date().toISOString() };
          records.push(record);
        }
      }
      // Recover untouched legacy mismatches after new receipts, manual and folder work.
      if (!record && idle && settings.enabled) {
        record = records.find(legacyCandidatePending);
        if (record) {
          record.retryLegacyCandidate = true;
          record.quarantineIntent = null;
          record.attempts = 0;
        }
      }
      if (!record && idle && settings.enabled && !batchProgress?.active) {
        const parent = records.find(canFindCopies);
        if (parent) {
          try {
            if (await scanCopies(parent)) continue;
          } catch (error) {
            if (records.includes(parent)) parent.detail = error.message;
          }
          if (records.includes(parent) && canFindCopies(parent) && automaticIdle.canStart(settings)) {
            parent.copyLookupDone = true;
            await save();
            notify(parent);
            continue;
          }
        }
      }
      if (!record) break;
      const incomingKey = incomingQueue.entries.has(record.key) ? record.key : null;
      if (incomingQueue.entries.get(incomingKey)?.ambiguousAfterRestart) record.ambiguousAfterRestart = true;
      const fromFolder = record.source === "folder";
      const policy = scanPolicy(settings.scanSettings);
      delete record.quarantineCheckPending;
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
      delete record.permissionFailure;
      let currentDigest = null, scannerTouched = false;
      try {
        const { bytes, digest } = await prepareScanInput(record, policy.mailMiB * 1024 * 1024);
        record.sha256 = digest;
        currentDigest = digest;
        scannerTouched = true;
        if (scanConnection.current && scanConnection.current.client.definitionSource !== settings.definitionSource) {
          scanConnection.discard();
        }
        if (!client || client.closed) {
          connection = scanConnection.acquire();
          client = connection.client;
          const health = connection.health || await client.request("health");
          if (!scannerReady(health)) {
            client.close();
            throw new Error(health.detail || t("mail044", "補助プログラムのバージョンが対応していません。"));
          }
          if (lastHealth?.code === "windows_permissions" && client.definitionSource === settings.definitionSource) {
            lastHealth = { ...health, checkedAt: new Date().toISOString() };
            applyScannerHealth(installation, lastHealth, DIRECT);
          }
          connection.health = health;
          engine = health.engine;
          configurable = health.scanSettingsVersion === 1;
        }
        record.engine = engine;
        if (!configurable && !defaultScanPolicy(policy)) throw new Error(t("scanHelperUpdate", "この検査設定には補助プログラムの更新が必要です。セットアップから更新してください。"));
        const result = await client.scan(bytes, record.sha256, configurable ? policy : undefined);
        record.status = result.status;
        record.engine = result.engine || engine;
        delete record.detailMessages;
        record.detail = result.detail;
        if (result.detailMessages) record.detailMessages = result.detailMessages;
        record.signatures = result.signatures || [];
        record.advisories = result.advisories || [];
        if (result.status !== "error") lastScan = { checkedAt: new Date().toISOString(),
          engine: record.engine, status: result.status, definitionSource: client.definitionSource || "addon",
          definitionTimestamp: result.definitionTimestamp ?? connection.health?.definitionTimestamp ?? null };
        record.nextRetry = null;
        if (result.status === "error") {
          scanConnection.discard(connection);
          connection = client = null;
        }
      } catch (error) {
        if (error instanceof WaitingForIdle) {
          record.status = "queued";
          record.attempts--;
          record.detail = t("mail038", "検査を待っています。");
          await save();
          continue;
        }
        if (error.permissionDetails) {
          record.permissionFailure = true;
          if (client?.definitionSource === settings.definitionSource) {
            lastHealth = permissionHealth(error);
            applyScannerHealth(installation, lastHealth, DIRECT);
          }
        }
        currentDigest = error.scanInputDigest || currentDigest;
        if (scannerTouched || client?.closed) {
          if (connection) scanConnection.discard(connection);
          connection = client = null;
        }
        record.sha256 = currentDigest;
        const finalLookupFailure = error.unscannedReason && record.source === "automatic" &&
          (record.attempts >= 2 || record === overflowPending);
        record.status = error.incomplete || finalLookupFailure ? "incomplete" : "error";
        record.nextRetry = null;
        if (error.unscannedReason === "emptyRead" && record.source === "automatic" &&
            record.attempts === 1 && !record.lastResult && !record.bulkRetryId) {
          record.status = "queued";
          record.nextRetry = Date.now() + 60000;
          record.detail = t("scanEmptyRetry", "メールの内容を取得できなかったため、対象を探し直して再試行します。");
        }
        if (finalLookupFailure) {
          record.unscannedReason = error.unscannedReason;
          if (error.unscannedReason === "unverifiedLocation") record.retryLegacyCandidate = true;
        }
        delete record.detailMessages;
        if (record.status !== "queued") record.detail = error.message || t("mail045", "検査に失敗しました。");
      }
      finishScanAttempt(record, currentDigest);
      let reviewFingerprint = record.sha256 ? "sha256:" + record.sha256 : null;
      if (previousReview?.fingerprint && !record.sha256 && record.status === "incomplete") {
        const attempt = JSON.stringify([record.status, record.attempts, record.source, record.folderJobId, record.bulkRetryId]);
        const reviewJobId = record.folderJobId;
        reviewFingerprint = await carryReviewFingerprint(record, previousReview.fingerprint);
        if ((!records.includes(record) && record !== overflowPending) || deleting.has(record.key) ||
            attempt !== JSON.stringify([record.status, record.attempts, record.source, record.folderJobId, record.bulkRetryId])) {
          // A retry or history operation superseded this attempt. Do not clear
          // its review snapshot, notify it, or complete the newer reservation.
          if (fromFolder && folderScan.job?.id === reviewJobId && folderScan.job.scanning) {
            await folderScan.complete("incomplete");
            await save();
          }
          continue;
        }
      }
      reconcileReview(record, previousReview, reviewFingerprint);
      let coalescedMove = false;
      const movedScan = movedScans.get(record);
      if (movedScan) {
        movedScans.delete(record);
        record = coalesceMovedScan(movedScan.original, record, movedScan.hash);
        coalescedMove = record === movedScan.original;
      }
      if (pendingMoveDuplicates.has(record) || pendingMoveOrigin.has(record)) await settlePendingMove(record);
      const quarantineConfig = settings.quarantine?.[record.locator.accountId];
      const autoQuarantine = !record.candidateOrigin && record.status === "detected" && !record.lastAttempt && record.source === "automatic" && quarantineConfig?.auto && record.quarantineIntent &&
          record.quarantineIntent.folderId === quarantineConfig.folderId && record.quarantineIntent.path === quarantineConfig.path &&
          record.quarantineIntent.activation === quarantineConfig.activation;
      record.updatedAt = new Date().toISOString();
      // Two automatic attempts total; no endless retry loop on bad mail/host.
      if (!fromFolder && record !== overflowPending && !record.bulkRetryId && scanFailed(record) && record.attempts < 2) {
        record.nextRetry = Date.now() + 60000;
      }
      finishRetry(record);
      if (record.candidateScan) {
        for (const parent of records) {
          const link = parent.candidateChecks?.find(check => check.key === record.key);
          if (link) Object.assign(link, {status:record.status, scanned:Boolean(record.sha256) &&
            ["clean","detected","advisory","incomplete"].includes(record.status)});
        }
      }
      if (fromFolder) {
        const flag = record.status === "detected" ? "notifiedDetection" :
          record.status === "advisory" ? (advisoryNotifies(record) ? "notifiedAdvisory" : null) : needsAttention(record, settings) ? "notifiedProblem" : null;
        if (flag && !folderScan.job[flag]) {
          folderScan.job[flag] = true;
          notify(record);
        }
        await folderScan.complete(record.status, record.sha256 ? {
          hint: await checkpointHint(record.locator), digest: record.sha256
        } : null);
      }
      // Reserve the detected result before yielding to storage/notification UI.
      if (autoQuarantine) startAutomaticQuarantine(record, quarantineConfig);
      await save();
      if (incomingKey) await incomingQueue.finish(incomingKey);
      if (!fromFolder && (record === overflowPending || !canFindCopies(record))) notify(record, coalescedMove);
      if (record === overflowPending && record.status !== "queued") await finishOverflow(record);
      await updateBadge();
    }
    completed = true;
  } catch (error) {
    if (retryContext && !retryContext.staging) {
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
      notify(interrupted);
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
    try {
      if (completed) scanConnection.release(connection);
      else scanConnection.discard();
    } finally { running = false; }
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
  const stored = await api.storage.local.get(null);
  const data = readStoredState(stored);
  stateStorage.restore(stored);
  directMigrationBackup = data.directMigrationBackup || null;
  incrementalMigrationBackup = stored.incrementalMigrationBackup || null;
  if (DIRECT && !directMigrationBackup) {
    directMigrationBackup = data.settings || data.records?.length ? await api.clamDirect.backup(JSON.stringify(stored)) : { notNeeded: true };
    incrementalMigrationBackup ||= directMigrationBackup;
    await api.storage.local.set({ directMigrationBackup, incrementalMigrationBackup });
  }
  if (DIRECT && !incrementalMigrationBackup) {
    const legacy = (Array.isArray(stored.records) && stored.records.length > 0) || stored.folderCheckpoint?.version === 1;
    incrementalMigrationBackup = legacy ? (!stored.directMigrationBackup && directMigrationBackup?.path ? directMigrationBackup :
      await api.clamDirect.backup(JSON.stringify(stored))) : { notNeeded: true };
    await api.storage.local.set({ incrementalMigrationBackup });
  }
  incomingQueue.restore(stored);
  settings = normalizeAutomaticSettings(data.settings);
  if (data.settings?.receiptGenerations) settings.receiptGenerations = data.settings.receiptGenerations;
  records = Array.isArray(data.records) ? data.records : [];
  overflowPending = data.overflowPending || null;
  overflowReport = data.overflowReport || null;
  if (overflowReport) overflowReport.encryptedZipCount ??= (overflowReport.recent || []).filter(encryptedZipOnly).length;
  if (overflowReport) overflowReport.recent = (overflowReport.recent || []).slice(0, 20);
  issue = typeof data.issue === "string" ? data.issue : "";
  receiptRecovery = typeof data.receiptRecovery?.token === "string" ? {
    token: data.receiptRecovery.token.slice(0, 80),
    folders: Array.isArray(data.receiptRecovery.folders) ? data.receiptRecovery.folders.slice(0, 32).filter(folder =>
      typeof folder?.accountId === "string" && typeof folder.path === "string") : []
  } : null;
  lastHealth = data.lastHealth || null;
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
  await incomingQueue.adoptQueued([...records, overflowPending]);
  if (incomingQueue.entries.size) await incomingQueue.markAmbiguousReceipts([...records, overflowPending, ...(overflowReport?.recent || [])]);
  let retryInterrupted = false;
  for (const record of [...records, ...(overflowPending ? [overflowPending] : []), ...(overflowReport?.recent || [])]) {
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
  }
  if (retryInterrupted) issue = [issue, t("bulkRetryRestart", "一括再検査が中断されました。検査結果を確認してください。未着手の履歴は保持しています。")].filter(Boolean).join(" ");
  excludePausedAutomatic();
  await api.menus.removeAll();
  api.menus.create({ id: "scan", title: t("mail051", "ClamAVで選択メールを検査"), contexts: ["message_list"] });
  api.menus.create({ id: "scan-folder", title: t("mail052", "ClamAVでフォルダーを検査"), contexts: ["folder_pane"] });
  await save();
  void automaticIdle.refresh(settings.idleAutomatic).catch(report);
  await helperInfo();
  await updateBadge();
}
function beginInitialization() {
  initializationError = null;
  return initialize().catch(error => { initializationError = error; report(error); throw error; });
}
let ready = beginInitialization();

api.messages.onNewMailReceived.addListener((folder, list) => {
  if (isDraftFolder(folder)) {
    // No enumeration/body retrieval for draft autosaves. Release a paged list
    // even when header folders omit the special-use metadata.
    if (list.id && api.messages.abortList) void api.messages.abortList(list.id).catch(() => {});
    return;
  }
  return ready.then(async () => {
    if (!settings.enabled || folder.accountId && !settings.accountIds.includes(folder.accountId) && !(await localAccountIds()).has(folder.accountId)) {
      if (list.id && api.messages.abortList) void api.messages.abortList(list.id).catch(report);
      return;
    }
    return enqueue(list, "automatic", folder);
  }).catch(report);
}, true);
// Only an explicit, content-verified move can establish this relationship.
// Ordinary copies and histories with independent human actions stay separate.
function coalesceMovedScan(original, duplicate, hash) {
  if (!records.includes(original) || !records.includes(duplicate) || original === duplicate ||
      original.candidateOrigin || duplicate.candidateOrigin || original.candidateAttempt || duplicate.candidateAttempt ||
      deleting.has(original.key) || deleting.has(duplicate.key) ||
      ["queued", "scanning", "deleted"].includes(original.status) ||
      ["queued", "scanning", "deleted"].includes(duplicate.status) ||
      duplicate.source !== "automatic" || duplicate.review || duplicate.reviewBeforeScan ||
      duplicate.quarantine || duplicate.lastResult || duplicate.lastAttempt || duplicate.bulkRetryId ||
      (duplicate.quarantineIntent && JSON.stringify(original.quarantineIntent) !== JSON.stringify(duplicate.quarantineIntent)) ||
      original.sha256 !== hash || duplicate.sha256 !== hash ||
      original.session !== session || duplicate.session !== session ||
      original.messageId !== duplicate.messageId ||
      JSON.stringify(original.locator) !== JSON.stringify(duplicate.locator)) return duplicate;
  const review = original.review || original.reviewBeforeScan;
  // Conflicting human judgments require an explicit decision, not deduplication.
  if (review && (original.status !== duplicate.status || reviewReason(original) !== reviewReason(duplicate))) return duplicate;
  // A rescan can finish while move verification awaits I/O. An older
  // destination result must not retract that newer verdict.
  const originalTime = Date.parse(original.updatedAt), duplicateTime = Date.parse(duplicate.updatedAt);
  if (originalTime >= duplicateTime && retainKnownDetection(original, duplicate, hash)) {
    reconcileReview(original, review, "sha256:" + hash);
    records.splice(records.indexOf(duplicate), 1);
    return original;
  }
  if (originalTime > duplicateTime || originalTime === duplicateTime && original.status === "detected" && duplicate.status !== "detected") {
    records.splice(records.indexOf(duplicate), 1);
    return original;
  }
  rememberResult(original);
  const fields = ["status", "detail", "detailMessages", "signatures", "advisories", "sha256", "engine", "scanSettings", "updatedAt", "unscannedReason", "attempts", "nextRetry"];
  for (const key of fields) {
    delete original[key];
    if (duplicate[key] !== undefined) original[key] = structuredClone(duplicate[key]);
  }
  finishScanAttempt(original, hash);
  reconcileReview(original, review, "sha256:" + hash);
  records.splice(records.indexOf(duplicate), 1);
  return original;
}

function pristineAutomaticPending(record) {
  return !record.candidateOrigin && !record.candidateAttempt && record.source === "automatic" && ["queued", "scanning"].includes(record.status) &&
    !record.review && !record.reviewBeforeScan && !record.quarantine && !record.lastResult && !record.lastAttempt &&
    !record.bulkRetryId && !record.folderJobId;
}
function queuedMoveDuplicate(record) {
  return pristineAutomaticPending(record) && record.status === "queued" && !record.sha256;
}
function sameMoveWork(original, duplicate) {
  return original !== duplicate && records.includes(original) && records.includes(duplicate) &&
    !deleting.has(original.key) && !deleting.has(duplicate.key) && queuedMoveDuplicate(duplicate) &&
    original.session === session && duplicate.session === session && original.messageId === duplicate.messageId &&
    JSON.stringify(original.locator) === JSON.stringify(duplicate.locator) &&
    JSON.stringify(original.quarantineIntent || null) === JSON.stringify(duplicate.quarantineIntent || null);
}
function linkPendingMove(original, duplicate) {
  if (!pristineAutomaticPending(original) || !sameMoveWork(original, duplicate) || pendingMoveOrigin.has(original) ||
      pendingMoveDuplicates.has(duplicate) || pendingMoveOrigin.has(duplicate) && pendingMoveOrigin.get(duplicate) !== original) return;
  if (!pendingMoveDuplicates.has(original)) pendingMoveDuplicates.set(original, new Set());
  pendingMoveDuplicates.get(original).add(duplicate);
  pendingMoveOrigin.set(duplicate, original);
}

function canSettlePendingMove(record) {
  return !record.candidateOrigin && record.source === "automatic" && !!record.sha256 && !record.lastAttempt &&
    ["clean", "detected", "incomplete", "advisory"].includes(record.status) &&
    !record.review && !record.reviewBeforeScan && !record.quarantine && !record.bulkRetryId &&
    !record.folderJobId && !record.lastResult;
}

async function settlePendingMove(original) {
  const parent = pendingMoveOrigin.get(original);
  if (parent) {
    const siblings = pendingMoveDuplicates.get(parent);
    siblings?.delete(original);
    if (!siblings?.size) pendingMoveDuplicates.delete(parent);
    pendingMoveOrigin.delete(original);
  }
  const linked = pendingMoveDuplicates.get(original);
  if (!linked?.size || !canSettlePendingMove(original)) return;
  // This optional optimization must not hold notifications, quarantine or the
  // scan queue indefinitely. Timed-out reads may finish, but cannot mutate work.
  let timer, stopped = false;
  const proof = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (stopped || !canSettlePendingMove(original)) return null;
      const expectedPosition = position({ id: original.messageId, folder: original.locator.folder });
      const digest = original.sha256, revision = moveRevisions.get(original);
      const candidates = [...linked].filter(duplicate => sameMoveWork(original, duplicate));
      if (!candidates.length) return null;
      const current = await api.messages.get(original.messageId);
      if (stopped) return null;
      const matches = position(current) === expectedPosition && sameEnvelope(current, original.locator) &&
        await sha256(await rawBytes(current.id, scanPolicy(original.scanSettings).mailMiB * 1024 * 1024, undefined, beforeAutomaticRead)) === digest;
      // Explicit moves can arrive during the read. Verify the latest location
      // within the same deadline, rather than using stale bytes or identities.
      if (stopped) return null;
      if (moveRevisions.get(original) !== revision) continue;
      return matches ? { expectedPosition, digest, revision, candidates } : null;
    }
    return null;
  };
  let verified;
  try {
    verified = await Promise.race([
      proof().catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })
    ]);
  } finally { stopped = true; clearTimeout(timer); }
  if (!verified) return; // Keep the independent scan when proof is unavailable.
  const { expectedPosition, digest, revision, candidates } = verified;
  const work = async () => {
    if (original.sha256 !== digest || moveRevisions.get(original) !== revision || original.lastAttempt || original.lastResult ||
        original.review || original.reviewBeforeScan || original.quarantine || original.bulkRetryId ||
        position({ id: original.messageId, folder: original.locator.folder }) !== expectedPosition) return;
    const redundant = candidates.filter(duplicate => sameMoveWork(original, duplicate));
    if (!redundant.length) return;
    await reserveRecords([original, ...redundant], async () => {
      const removed = new Set(redundant);
      await persistState(records.filter(record => !removed.has(record)));
      records = records.filter(record => !removed.has(record));
      for (const duplicate of redundant) {
        linked.delete(duplicate);
        pendingMoveOrigin.delete(duplicate);
        if (incomingQueue.entries.has(duplicate.key)) await incomingQueue.finish(duplicate.key);
      }
      if (!linked.size) pendingMoveDuplicates.delete(original);
    });
  };
  recordChanges = recordChanges.catch(() => {}).then(work);
  await recordChanges.catch(report); // A failed save must retain the queued scan.
}

// Unverified intermediate locations are hints for later explicit moves only.
// They must never become a display/action target or transfer a prior verdict.
function moveIdentity(record) {
  return JSON.stringify([record.locator, record.messageId, record.session, record.sha256,
    record.lastResult, record.lastAttempt, record.review, record.reviewBeforeScan,
    record.quarantine, record.bulkRetryId, record.folderJobId]);
}
function moveHint(record) {
  const hint = unverifiedMoves.get(record);
  if (!hint) return null;
  if (hint.expires <= Date.now() || hint.identity !== moveIdentity(record)) {
    unverifiedMoves.delete(record);
    return null;
  }
  return hint.message;
}
function moveLocationStamp(record) {
  return JSON.stringify([record.messageId, record.session, record.locator, record.quarantine]);
}

function pendingMoveFollower(record, primary) {
  return pendingMoveOrigin.get(record) === primary && !deleting.has(record.key) &&
    pristineAutomaticPending(record) && (!record.sha256 || record.sha256 === primary.sha256);
}

function moveEnvelope(message) {
  return JSON.stringify([message.headerMessageId || "", message.author || "", message.subject || "",
    message.date ? new Date(message.date).toISOString() : ""]);
}

// Bound body I/O without making digest-free input recovery wait for a slot.
async function moveDigest(messageId, beforeRead) {
  if (activeMoveProofs >= 4) await new Promise(resolve => moveProofWaiters.push(resolve));
  else activeMoveProofs++;
  let active = true, timer;
  const expired = () => new Error("Move verification expired");
  const check = () => { if (!active) throw expired(); };
  try {
    const work = async () => {
      const digest = await sha256(await rawBytes(messageId, MAX_TRANSFER_BYTES, check, beforeRead));
      check(); return digest;
    };
    return await Promise.race([work(), new Promise((resolve, reject) => {
      timer = inputTimers.set(() => { active = false; reject(expired()); }, 10000);
    })]);
  } finally {
    active = false; inputTimers.clear(timer);
    const next = moveProofWaiters.shift();
    if (next) next();
    else activeMoveProofs--;
  }
}

// External moves (including Undo) update the display only after content
// verification. Our own quarantine/deletion operations retain their own locks.
async function applyMove(oldMessages, newMessages, digests, allowed = null) {
  const envelope = moveEnvelope;
  const tracked = new Map(), destinations = new Map();
  for (const record of new Set([...records, ...(overflowReport?.recent || []), ...(overflowPending ? [overflowPending] : [])])) {
    if (allowed && !allowed.has(record)) continue;
    const locations = [ { id: record.messageId, folder: record.locator.folder, ...record.locator }, moveHint(record) ].filter(Boolean);
    for (const location of locations) {
      const key = JSON.stringify([accountOf(location), location.folder?.path, envelope(location)]);
      if (!tracked.has(key)) tracked.set(key, []);
      if (!tracked.get(key).includes(record)) tracked.get(key).push(record);
    }
  }
  for (const message of newMessages) {
    if (!realFolder(message.folder) || message.external) continue;
    const key = envelope(message);
    if (!destinations.has(key)) destinations.set(key, []);
    destinations.get(key).push(message);
  }
  let changed = false, examined = 0;
  const recoveries = [];
  for (const old of oldMessages) {
    const key = JSON.stringify([accountOf(old), old.folder?.path, envelope(old)]);
    const possible = tracked.get(key) || [];
    // Yield for tracked work, but do not add a timer for every untracked mail.
    if (possible.length || ++examined % 100 === 0) await yieldBatch();
    const eligible = possible.filter(record => {
      const hinted = moveHint(record);
      const source = hinted && position(hinted) === position(old) ? hinted :
        { id: record.messageId, folder: record.locator.folder };
      return sameEnvelope(old, record.locator) && old.folder?.path === source.folder?.path &&
        (record.session !== session || !Number.isInteger(source.id) || source.id === old.id);
    });
    const canonical = eligible.map(item => pendingMoveOrigin.get(item) || item);
    const primary = canonical[0];
    const linkedGroup = eligible.length > 1 && primary && eligible.includes(primary) && canonical.every(item => item === primary) &&
      (pristineAutomaticPending(primary) || canRecoverMovedInput(primary) || canSettlePendingMove(primary)) &&
      eligible.every(item => item === primary || pendingMoveFollower(item, primary));
    if (eligible.length !== 1 && !linkedGroup) continue;
    const record = linkedGroup ? primary : eligible[0];
    if (deleting.has(record.key) || record.status === "deleted") continue;
    const hash = record.sha256 || record.lastResult?.sha256;
    if (!hash && !["queued", "scanning"].includes(record.status) && !canRecoverMovedInput(record)) continue;
    const before = JSON.stringify([record.locator, record.messageId, record.session, record.quarantine?.status]);
    const groupLocations = linkedGroup ? new Map(eligible.map(item => [item, moveLocationStamp(item)])) : null;
    // The original move already linked these records. A finishing scan can
    // verify the shared current location independently of the next move proof.
    // Register that reconciliation before I/O lets it finish and drop the link.
    if (linkedGroup && hash) for (const duplicate of eligible) {
      if (duplicate !== record && !movedScans.has(duplicate)) movedScans.set(duplicate, { original: record, hash });
    }
    const candidates = destinations.get(envelope(record.locator)) || [];
    if (candidates.length > 20) continue;
    // Pending work with no prior digest has no verdict to transfer. A unique
    // move-event target can redirect it; drain still reads/verifies its bytes.
    const matches = !hash && candidates.length === 1 ? [...candidates] : [];
    if (hash) for (const candidate of candidates) {
      try {
        if (!digests.has(candidate.id)) digests.set(candidate.id, moveDigest(candidate.id, record.source === "automatic" ? beforeAutomaticRead : undefined));
        if (await digests.get(candidate.id) === hash) matches.push(candidate);
      }
      catch { /* An unreadable move cannot transfer a prior verdict. */ }
    }
    if ((record.sha256 || record.lastResult?.sha256) !== hash || deleting.has(record.key) || record.status === "deleted" ||
        JSON.stringify([record.locator, record.messageId, record.session, record.quarantine?.status]) !== before) continue;
    if (matches.length !== 1) {
      if (hash && candidates.length === 1 && sameEnvelope(candidates[0], record.locator)) {
        for (const item of linkedGroup ? eligible : [record]) {
          unverifiedMoves.set(item, { message: structuredClone(candidates[0]), identity: moveIdentity(item), expires: Date.now() + 60000 });
        }
      }
      continue;
    }
    unverifiedMoves.delete(record);
    if (record.source === "automatic" && accountOf(matches[0]) !== record.locator.accountId) {
      if (recentLocalEvent(matches[0])?.origin === record.locator.accountId) record.receivedAccountId ??= record.locator.accountId;
      else delete record.receivedAccountId;
      record.quarantineIntent = null;
    }
    refreshQuarantineLocation(record, matches[0]);
    record.session = session;
    moveRevisions.set(record, (moveRevisions.get(record) || 0) + 1);
    if (linkedGroup) for (const duplicate of eligible) {
      if (duplicate !== record && records.includes(duplicate) && !deleting.has(duplicate.key) && duplicate.status !== "deleted" &&
          moveLocationStamp(duplicate) === groupLocations.get(duplicate) &&
          (hash && duplicate.sha256 === hash || pristineAutomaticPending(duplicate) && !duplicate.sha256)) {
        // Completion may have removed the pending relationship. The captured
        // location plus matching bytes still prove this explicit move; retain
        // any human judgment and let coalesceMovedScan enforce merge guards.
        refreshQuarantineLocation(duplicate, matches[0]);
        duplicate.session = session;
        moveRevisions.set(duplicate, (moveRevisions.get(duplicate) || 0) + 1);
        unverifiedMoves.delete(duplicate);
      }
    }
    if ((!hash && pristineAutomaticPending(record)) || pendingMoveDuplicates.has(record)) {
      const pending = records.filter(item => item !== record && item.session === session && item.messageId === record.messageId &&
        JSON.stringify(item.locator) === JSON.stringify(record.locator));
      if (pending.length === 1) linkPendingMove(record, pending[0]);
      else if (linkedGroup) for (const duplicate of pending) linkPendingMove(record, duplicate);
    }
    if (canRecoverMovedInput(record)) recoveries.push([record, position(matches[0])]);
    if (hash) {
      const duplicates = records.filter(item => item !== record && item.session === session &&
        item.messageId === record.messageId && JSON.stringify(item.locator) === JSON.stringify(record.locator));
      if (duplicates.length === 1) {
        const duplicate = duplicates[0];
        if (["queued", "scanning"].includes(duplicate.status)) movedScans.set(duplicate, { original: record, hash });
        else coalesceMovedScan(record, duplicate, hash);
      }
    }
    changed = true;
  }
  if (changed) await save();
  for (const [record, expectedPosition] of recoveries) await recoverMovedInput(record, expectedPosition);
}

function unscannedMoveSource(old, currentById) {
  const matching = (currentById.get(old.id) || []).filter(record => sameEnvelope(old, record.locator) &&
    record.session === session && record.messageId === old.id && record.locator.folder?.path === old.folder?.path);
  return matching.length > 0 && matching.every(record => !record.sha256 && !record.lastResult?.sha256 &&
    (["queued", "scanning"].includes(record.status) || canRecoverMovedInput(record)));
}

// Only completed metadata enters the scheduling gate. Retain later metadata
// while an earlier notification is incomplete so A→B→C can be replayed in order.
function moveIntakeError() {
  return new Error(t("moveIntakeExpired", "移動通知の一覧を確認できませんでした。履歴の場所は自動更新せずに残しています。必要ならThunderbirdのメール一覧から再検査してください。"));
}
function pruneMoveIntakes() {
  // Header scheduling contains only brief cooperative yields. Do not remove
  // replay edges halfway through registering their ordered dependencies.
  if ([...moveIntakes].some(intake => intake.scheduling)) return;
  const now = Date.now();
  const expire = intake => {
    intake.expired = true;
    moveIntakes.delete(intake);
    if (!intake.scheduled) report(moveIntakeError());
  };
  for (const intake of moveIntakes) if (now - intake.startedAt >= 60000) expire(intake);
  const trim = () => {
    let pending = false, headers = 0;
    for (const intake of moveIntakes) {
      if (!intake.scheduled) pending = true;
      else if (!pending) { moveIntakes.delete(intake); continue; }
      headers += (intake.oldMessages?.length || 0) + (intake.newMessages?.length || 0);
    }
    return headers;
  };
  let headers = trim();
  while (moveIntakes.size > 1000 || headers > 100000) {
    expire(moveIntakes.values().next().value);
    headers = trim();
  }
}

// Correlate header-only new-mail and move notifications in either order.
const localEvents = new Map();
function rememberLocalEvent(message, event) {
  const key = position(message);
  localEvents.delete(key);
  localEvents.set(key, {...event, locator:locator(message), expires:Date.now() + 60000});
  if (localEvents.size > 2000) localEvents.delete(localEvents.keys().next().value);
}
function recentLocalEvent(message) {
  const event = localEvents.get(position(message));
  return event?.expires > Date.now() && sameEnvelope(message, event.locator) ? event : null;
}

async function scheduleMove(oldMessages, newMessages, allowed = null) {
  const destinations = new Map();
  for (const message of newMessages) {
    const key = moveEnvelope(message);
    if (!destinations.has(key)) destinations.set(key, []);
    destinations.get(key).push(message);
  }
  if (!allowed && (incomingQueue.entries.size || settings.enabled)) {
    let local;
    const admit = [];
    const sourceCounts = new Map();
    for (const old of oldMessages) {
      const key = moveEnvelope(old);
      sourceCounts.set(key, (sourceCounts.get(key) || 0) + 1);
    }
    const relocate = async () => {
      for (const old of oldMessages) {
        const entry = incomingQueue.find(session, old.id);
        const key = moveEnvelope(old);
        const targets = destinations.get(key);
        if (sourceCounts.get(key) !== 1 || targets?.length !== 1) continue;
        const target = targets[0];
        const crossAccount = accountOf(target) !== accountOf(old);
        if (crossAccount) {
          if (!settings.enabled || !settings.accountIds.includes(accountOf(old)) || !localScanTarget(target) || isDraftFolder(old.folder)) continue;
          local ??= await localAccountIds();
          if (!local.has(accountOf(target))) continue;
          const newArrival = recentLocalEvent(target)?.arrival;
          const origin = accountOf(old);
          rememberLocalEvent(target, {origin});
          rememberLocalEvent(old, {origin, target});
          if ((old.new || target.new || newArrival) && !entry && overflowPending?.messageId !== old.id &&
              !records.some(record => record.session === session && record.messageId === old.id)) admit.push([target, old.folder]);
        }
        if (!entry || position(old) !== position({ id: entry.messageId, folder: entry.locator.folder }) ||
            !sameEnvelope(old, entry.locator)) continue;
        const targetReceipt = incomingQueue.find(session, target.id);
        if (targetReceipt && targetReceipt !== entry && !entry.ambiguousAfterRestart && !targetReceipt.ambiguousAfterRestart &&
            !target.external && realFolder(target.folder) && sameEnvelope(target, entry.locator) &&
            sameEnvelope(target, targetReceipt.locator) && position(target) === position({id:targetReceipt.messageId,folder:targetReceipt.locator.folder}) &&
            (!target.size || !entry.locator.size || target.size === entry.locator.size) &&
            entry.receiptGeneration === targetReceipt.receiptGeneration &&
            JSON.stringify(entry.quarantineIntent) === JSON.stringify(targetReceipt.quarantineIntent) &&
            entry.quarantineCheckPending === targetReceipt.quarantineCheckPending &&
            ![...records, overflowPending].some(item => item && (item.key === entry.key || item.key === targetReceipt.key))) {
          await incomingQueue.finish(entry.key);
          continue;
        }
        if (targetReceipt && running && targetReceipt !== entry &&
            records.some(record => record.key === entry.key) &&
            !records.some(record => record.key === targetReceipt.key) &&
            overflowPending?.key !== targetReceipt.key) {
          // Bring only the notified destination into the existing move proof.
          // The independent receipt survives until equivalent bytes are proven.
          await stageIncomingCandidate(targetReceipt);
        }
        if (target.external || !realFolder(target.folder) || !sameEnvelope(target, {...entry.locator, accountId:accountOf(target)}) ||
            (!crossAccount && target.size && entry.locator.size && target.size !== entry.locator.size) ||
            (targetReceipt && targetReceipt !== entry)) continue;
        const location = locator(target);
        await incomingQueue.relocate(entry, target.id, location);

      }
    };
    recordChanges = recordChanges.catch(() => {}).then(relocate);
    await recordChanges;
    for (const [target, folder] of admit) await enqueue({messages:[target]}, "automatic", folder);
  }
  const currentById = new Map();
  for (const record of [...records, ...(overflowPending ? [overflowPending] : [])]) {
    if (!currentById.has(record.messageId)) currentById.set(record.messageId, []);
    currentById.get(record.messageId).push(record);
  }
  const jobs = [], digests = new Map(), known = [], groups = [];
  for (const old of oldMessages) {
    if (unscannedMoveSource(old, currentById)) groups.push([old]);
    else known.push(old);
  }
  // Keep bulk, already-scanned work together so its history index and durable
  // refresh are built once. Digest-free recoveries in the same event bypass it.
  if (known.length) groups.push(known);
  for (const group of groups) {
    const targets = [...new Set(group.flatMap(old => destinations.get(moveEnvelope(old)) || []))];
    // Reserve both ends before the next notification is accepted. A→B→C
    // stays ordered even when A→B has not established a verified location.
    const keys = new Set([...group.map(position), ...targets.map(position)]);
    const prior = [...new Set([...keys].map(key => moveJobs.get(key)).filter(Boolean))];
    const job = Promise.all(prior).then(() => applyMove(group, targets, digests, allowed)).catch(report);
    for (const key of keys) moveJobs.set(key, job);
    void job.then(() => {
      for (const key of keys) if (moveJobs.get(key) === job) moveJobs.delete(key);
    });
    jobs.push(job);
    if (jobs.length % 100 === 0) await yieldBatch();
  }
  return jobs;
}

api.messages.onMoved?.addListener((originals, moved) => {
  const receipt = { startedAt: Date.now(), scheduled: false, expired: false };
  moveIntakes.add(receipt);
  pruneMoveIntakes();
  const check = () => {
    if (receipt.expired || Date.now() - receipt.startedAt >= 60000) throw moveIntakeError();
  };
  const read = async () => {
    await ready;
    const oldMessages = [], newMessages = [];
    for await (const message of messagePages(api.messages, originals, check)) oldMessages.push(message);
    for await (const message of messagePages(api.messages, moved, check)) newMessages.push(message);
    check();
    const intake = moves.catch(() => {}).then(async () => {
      check();
      receipt.scheduling = true;
      try {
        receipt.oldMessages = oldMessages; receipt.newMessages = newMessages;
        receipt.candidates = new Set(quarantineHistory());
        const jobs = await scheduleMove(oldMessages, newMessages);
        // A later notification may already have been attempted before this
        // event exposed its source. Replay only later metadata, never old verdicts.
        let later = false;
        for (const other of moveIntakes) {
          if (other === receipt) { later = true; continue; }
          if (later && other.scheduled && !other.expired) jobs.push(...await scheduleMove(other.oldMessages, other.newMessages, other.candidates));
        }
        receipt.scheduled = true;
        return jobs;
      } finally { receipt.scheduling = false; pruneMoveIntakes(); }
    });
    moves = intake.then(() => {}, report);
    return intake.then(jobs => Promise.all(jobs));
  };
  return read().catch(error => {
    receipt.scheduled = true;
    moveIntakes.delete(receipt);
    pruneMoveIntakes();
    report(error);
  });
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
    .then(() => { resultsFilter = null; resultsRequest = crypto.randomUUID(); return openDashboard(); }).catch(report);
});
api.browserAction.onClicked.addListener(() => {
  void ready.then(async () => {
    if (toolbarState().setup) setupRequest = crypto.randomUUID();
    else if (records.some(record => needsAttention(record, settings)) || overflowReport?.total || issue) { resultsFilter = "attention"; resultsRequest = crypto.randomUUID(); }
    await openDashboard();
  }).catch(report);
});
api.notifications.onClicked.addListener(id => {
  if (lastHealth?.code === "windows_permissions" && records.some(record => record.key === id && record.permissionFailure)) {
    setupRequest = crypto.randomUUID();
  } else {
    resultsFilter = null;
    resultsRequest = crypto.randomUUID();
  }
  void openDashboard().catch(report);
});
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
      case "state": {
        const waiting = new Set(incomingQueue.entries.keys());
        const slots = overflowPending ? [...records, overflowPending] : records;
        for (const record of slots) {
          if (record.status === "queued" || legacyCandidatePending(record)) waiting.add(record.key);
          else waiting.delete(record.key);
        }
        return { ok: true, directMigrationBackup, settings, records, waitingCount: waiting.size, incomingCount: incomingQueue.entries.size, oldestIncoming: incomingQueue.entries.values().next().value?.createdAt || null, overflowPending, overflowReport, issue, receiptRecovery, lastHealth, lastScan, resultsRequest, resultsFilter, setupRequest, installation, helperRemoved, maintenance: maintenanceActive(), batch: batchProgress, folderRequest,
          idleState: automaticIdle.waitingState,
          idleWaiting: !automaticIdle.canStart(settings) && settings.enabled &&
            ([...incomingQueue.entries.values()].some(entry => waiting.has(entry.key) && settings.accountIds.includes(receiptAccount(entry)) &&
              (entry.receiptGeneration || null) === (settings.receiptGenerations?.[receiptAccount(entry)] || null)) ||
              slots.some(record => legacyCandidatePending(record) || record.source === "automatic" && record.status === "queued" && settings.accountIds.includes(receiptAccount(record)))),
          resultActionsBusy: Boolean(running || folderScan.active || deleting.size),
          folderJob: folderScan.snapshot(), accounts: (await api.accounts.list())
          .filter(account => ["imap", "pop3", "none"].includes(account.type))
          .map(account => ({ id: account.id, name: account.name, type: account.type })) };
      }
      case "acknowledgeReceiptRecovery": {
        if (!receiptRecovery || request.token !== receiptRecovery.token) throw new Error(t("receiptRecoveryChanged", "新しい未受付があります。案内を確認してください。"));
        const work = async () => {
          if (!receiptRecovery || request.token !== receiptRecovery.token) throw new Error(t("receiptRecoveryChanged", "新しい未受付があります。案内を確認してください。"));
          const token = receiptRecovery.token;
          await persistState(records, overflowPending, null, issue === receiptRecoveryMessage() ? "" : issue);
          if (receiptRecovery?.token === token) {
            receiptRecovery = null;
            receiptRecoveryDirty = false;
            if (issue === receiptRecoveryMessage()) issue = "";
          } else {
            receiptRecoveryDirty = true;
            void saveReceiptRecovery();
          }
          await updateBadge();
          return { ok: true };
        };
        recordChanges = recordChanges.catch(() => {}).then(work);
        return await recordChanges;
      }
      case "helperInfo":
        return { ok: true, installation: await helperInfo(), health: lastHealth };
      case "helperPlan": {
        await settingsChanges.catch(() => {});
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
        await settingsChanges.catch(() => {});
        if (DIRECT) throw new Error(t("directNoSetup", "この拡張では補助プログラムの別途導入・更新は不要です。"));
        if (request.acknowledged !== true || running || folderScan.active || batchProgress?.active || deleting.size) throw new Error(t("mail065", "処理を停止し、Terminalで補助プログラムの削除が完了したことを確認してください。"));
        helperRemoved = true;
        settings = { ...settings, enabled: false, accountIds: [] };
        excludePausedAutomatic();
        installation = { state: "removed", detail: t("mail066", "Terminalでの削除完了を利用者が確認しました。") };
        await save();
        return { ok: true };
      case "settings":
        return await changeSettings(request.settings, request.expectedSettings);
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
      case "locateHistory":
        return await locateHistory(request.key, undefined, undefined, request.bulk === true);
      case "scanCopies": {
        if (request.session !== session || !Array.isArray(request.positions) || !request.positions.length ||
            request.positions.length > 20 || !await scanCopies(deletable(request.key), request.positions))
          throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        void drain().catch(report);
        return {ok:true};
      }
      case "scanHistoryCandidate":
        if (request.bulk && (deletable(request.key).candidateScanKey || null) !== request.previousKey)
          throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        if (request.session !== session || !Number.isInteger(request.messageId) || typeof request.position !== "string") throw new Error(t("mail080", "検査結果が変わりました。操作をやり直してください。"));
        return await locateHistory(request.key, request.messageId, request.position, request.bulk === true);
      case "checkRetryTargets": {
        requestedKeys(request.keys);
        const failures = [];
        for (const key of request.keys) {
          const record = deletable(key);
          try { await resolveRecord(structuredClone(record)); }
          catch (error) {
            if (!error.unscannedReason) throw error;
            failures.push({key, detail:error.message});
          }
        }
        return {ok:true, failures};
      }
      case "retry":
        return await retryRecord(request.key, request.checkedLocation === true);
      case "retryMany":
        return await retryMany(request.keys, request.checkedLocation === true);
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
            const change = async () => reserveRecords([record], async () => {
              if (request.stamps[record.key] !== reviewStamp(record)) throw new Error(t("reviewChanged", "検査結果が変わりました。選び直してください。"));
              let fingerprint = record.sha256 ? "sha256:" + record.sha256 : null;
              if (request.reviewed && !fingerprint) {
                try { fingerprint = (await verified(record)).fingerprint; } catch { /* Acknowledge the result, but do not carry it through a rescan. */ }
              }
              if (request.stamps[record.key] !== reviewStamp(record)) throw new Error(t("reviewChanged", "検査結果が変わりました。選び直してください。"));
              const candidate = { ...record };
              if (request.reviewed) candidate.review = { at: new Date().toISOString(), note: request.note.trim(),
                resultHash: record.sha256 || null, reason: reviewReason(record), fingerprint };
              else delete candidate.review;
              await persistState(records.map(item => item === record ? candidate : item));
              if (candidate.review) record.review = candidate.review;
              else delete record.review;
              await updateBadge().catch(report);
            });
            recordChanges = recordChanges.catch(() => {}).then(change);
            await recordChanges;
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
        if (progress.phase === "prepare" && deletionPreparation) deletionPreparation.cancel();
        if (progress.operation === "retry" && retryContext) {
          if (retryContext.staging) return { ok: true };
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
        return await forgetRecords(request.token);
      }
      case "prepareDeleteBatch":
        return await prepareBatch(request.keys, request.preparationId, request.recover === true);
      case "cancelDeletePreparation": {
        if (typeof request.preparationId !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(request.preparationId)) return { ok: true };
        if (deletionPreparation?.id === request.preparationId) deletionPreparation.cancel();
        else {
          for (const [id, when] of cancelledPreparations) if (Date.now() - when > 300000) cancelledPreparations.delete(id);
          cancelledPreparations.set(request.preparationId, Date.now());
          while (cancelledPreparations.size > 100) cancelledPreparations.delete(cancelledPreparations.keys().next().value);
        }
        return { ok: true };
      }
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
            overflowReport.encryptedZipCount = (overflowReport.encryptedZipCount || 0) + (before.encryptedZipCount || 0);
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
        if (!record || record.status === "deleted" || deleting.has(record.key)) throw new Error(t("mail078", "検査対象を照合できません。メール一覧から確認してください。"));
        if (!record.sha256) throw Object.assign(new Error(t("mail078", "検査対象を照合できません。メール一覧から確認してください。")), { unscannedReason: "unverifiedLocation" });
        const message = await resolveRecord(record);
        if (await sha256(await rawBytes(message.id)) !== record.sha256) {
          throw Object.assign(new Error(t("mail079", "メール内容が検査時から変わっています。再検査してください。")), {unscannedReason:"contentChanged"});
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
          accountId: message.folder.accountId, status: record.status, isCandidate:Boolean(record.candidateOrigin), receiptDifferences:record.candidateOrigin?.differences, signatures: record.signatures || [] };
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
  } catch (error) { return { ok: false, error: error.message || t("mail083", "操作に失敗しました。"), ...(error.unscannedReason ? {lookupFailed:true} : {}), ...(error.setupRequired ? { setupRequired: true } : {}), ...(initializationError ? { startupFailed: true } : {}) }; }
});

// Timers are sufficient for a persistent MV2 background page. Restart recovery
// uses persisted records, not timers or Thunderbird's ephemeral numeric IDs.
setInterval(() => {
  void ready.then(async () => {
    if (pendingMaintenance && !pendingMaintenance.applying && Date.now() > pendingMaintenance.expires) releaseMaintenance();
    if (maintenanceActive() || helperRemoved) return;
    pruneMoveIntakes();
    void automaticIdle.refresh(settings.idleAutomatic).catch(report);
    void saveReceiptRecovery();
    void recoverReceipts().catch(report);
    for (const record of records) {
      if (!deleting.has(record.key) && scanFailed(record) && record.nextRetry && record.nextRetry <= Date.now() &&
          (record.source === "manual" || (settings.enabled && settings.accountIds.includes(receiptAccount(record))))) {
        record.status = "queued";
        record.nextRetry = null;
      }
    }
    await drain();
  }).catch(report);
}, 10000);
void ready.then(drain).catch(report);
