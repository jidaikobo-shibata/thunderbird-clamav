import { windowsPermissionError } from "./scanner-health.mjs";
import { directRuntime, directPort } from "./direct-transport.mjs";
import { scanPolicy } from "./scan-policy.mjs";
import { isReviewed } from "./review.mjs";
import { t, uiLanguage, localizeDetail } from "./i18n.mjs";
export const MAX_BYTES = 25 * 1024 * 1024;
export const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
export const CHUNK_BYTES = 64 * 1024;
export const SCAN_INPUT_TIMEOUT_MS = 60000;
export const REVIEW_FINGERPRINT_TIMEOUT_MS = 10000;
export const HOST = "local.clam_mail_check";
export const DEFAULTS = Object.freeze({
  enabled: false, accountIds: [], notifications: true
});
/** Preserve legacy OFF as an empty selection; never infer opt-in from saved IDs. */
export function normalizeAutomaticSettings(value = {}) {
  const settings = { ...DEFAULTS, ...value };
  const ids = Array.isArray(settings.accountIds) ? [...new Set(settings.accountIds.filter(id => typeof id === "string"))] : [];
  const accountIds = settings.enabled === true ? ids : [];
  return { enabled: accountIds.length > 0, notifications: settings.notifications, accountIds,
    ...(value.quietEncryptedZip === true ? { quietEncryptedZip: true } : {}),
    ...(value.idleAutomatic === true ? { idleAutomatic: true } : {}),
    ...(value.definitionSource === "gui" ? { definitionSource: "gui" } : {}),
    ...(value.quarantine ? { quarantine: structuredClone(value.quarantine) } : {}),
    ...(value.scanSettings ? { scanSettings: scanPolicy(value.scanSettings) } : {}) };
}
export const LABELS = Object.freeze({
  queued: t("mail084", "検査待ち"), scanning: t("mail085", "検査中"), clean: t("mail086", "未検出"),
  detected: t("mail087", "脅威候補を検出"), incomplete: t("mail088", "一部または全部が未検査"), error: t("mail089", "検査失敗"),
  advisory: t("scanAdvisory", "注意情報"), deleted: t("mail090", "完全削除済み")
});
export const receiptAccount = record => record.receivedAccountId || record.locator.accountId;
export const pausedAutomatic = (record, settings) => record.source === "automatic" && record.status === "queued" &&
  (!settings.enabled || !settings.accountIds.includes(receiptAccount(record)));
export const encryptedZipOnly = record => record.status === "incomplete" && !record.lastAttempt &&
  !record.unscannedReason && !record.advisories?.length && record.signatures?.length > 0 &&
  record.signatures.every(signature => signature === "Heuristics.Encrypted.Zip");
export const needsAttention = (record, settings) => !(settings?.quietEncryptedZip && encryptedZipOnly(record)) &&
  !(record.status === "incomplete" && record.unscannedReason === "ambiguousMessage" &&
    record.candidateChecks?.length && record.candidateChecks.every(check => check.scanned)) && ["detected", "incomplete", "error", "advisory"].includes(record.status) && !isReviewed(record);

export function accountOf(message) {
  return message.folder?.accountId || "";
}

export function locator(message) {
  return {
    accountId: accountOf(message), folder: message.folder,
    headerMessageId: message.headerMessageId || "",
    author: message.author || "", subject: message.subject || "",
    date: message.date ? new Date(message.date).toISOString() : "",
    size: message.size || 0
  };
}

export function sameEnvelope(message, saved) {
  return accountOf(message) === saved.accountId &&
    (message.headerMessageId || "") === saved.headerMessageId &&
    (message.author || "") === saved.author &&
    (message.subject || "") === saved.subject &&
    (message.date ? new Date(message.date).toISOString() : "") === saved.date;
}

export function validateSettings(value, knownIds) {
  if (!value || typeof value.enabled !== "boolean" ||
      typeof value.notifications !== "boolean" ||
      (value.quietEncryptedZip !== undefined && typeof value.quietEncryptedZip !== "boolean") ||
      (value.idleAutomatic !== undefined && typeof value.idleAutomatic !== "boolean") || !Array.isArray(value.accountIds) ||
      value.accountIds.some(id => typeof id !== "string" || !knownIds.includes(id))) {
    throw new Error(t("mail091", "設定値が不正です。画面を開き直してください。"));
  }
  if (value.enabled && !value.accountIds.length) {
    throw new Error(t("mail092", "自動検査するアカウントを選択してください。"));
  }
  if (value.scanSettings !== undefined) scanPolicy(value.scanSettings);
  if (value.definitionSource !== undefined && !["addon", "gui"].includes(value.definitionSource)) throw new Error(t("mail091", "設定値が不正です。画面を開き直してください。"));
  return normalizeAutomaticSettings(value);
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function* messagePages(api, first, check) {
  let page = first;
  let complete = false;
  try {
    while (page) {
      check?.();
      for (const message of page.messages) { check?.(); yield message; }
      if (!page.id) { complete = true; break; }
      page = await api.continueList(page.id);
      check?.();
    }
  } finally {
    if (!complete && page?.id && api.abortList) {
      try { await api.abortList(page.id); } catch { /* Already finalized. */ }
    }
  }
}

export class NativeClient {
  constructor(runtime, definitionSource) {
    this.definitionSource = definitionSource;
    this.direct = directRuntime(runtime);
    this.macOS = false;
    this.platformReady = this.direct ? Promise.resolve().then(() => runtime.getPlatformInfo?.())
      .then(platform => { this.macOS = platform?.os === "mac"; this.platform = platform?.os; }).catch(() => {}) : Promise.resolve();
    this.port = this.direct ? directPort(globalThis.messenger.clamDirect) : runtime.connectNative(HOST);
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
    this.port.onMessage.addListener(message => {
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.detailMessages) message.detail = localizeDetail(message);
      if (request.shared && ["ready", "accepted"].includes(message.status) && message.definitionSource !== "gui") {
        request.reject(new Error(t("definitionSourceMismatch", "選択したウイルス定義の参照先を確認できません。")));
      } else request.resolve(message);
    });
    this.port.onDisconnect.addListener(() => {
      if (!this.direct) {
        this.close(t("mail093", "補助プログラムとの接続が切れました。登録状態を確認してください。"));
        return;
      }
      const message = String(this.port.error?.message || "");
      this.close(windowsPermissionError(message) ||
        t("directDisconnected", "内蔵の検査処理との接続が切れました。設定で状態を確認してください。") +
        (message ? " " + message.slice(0, 300) : ""));
    });
  }

  request(op, values = {}, timeout = 15000) {
    // The first direct request includes fixed-path executable verification.
    // RPC deadlines in the privileged bridge remain bounded independently.
    if (this.direct && timeout === 15000) return this.platformReady.then(() => this.sendRequest(op, values, this.macOS ? 45000 : timeout));
    return this.sendRequest(op, values, timeout);
  }

  sendRequest(op, values, timeout) {
    if (this.closed) return Promise.reject(this.closeError || new Error(this.direct ? t("directUnavailable", "内蔵の検査処理を開始できません。設定で状態を確認してください。") : t("mail094", "補助プログラムに接続できません。")));
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(this.direct ? t("directUnavailable", "内蔵の検査処理を開始できません。設定で状態を確認してください。") : t("mail095", "補助プログラムの応答がありません。")), timeout);
      const shared = this.direct && (!this.platform || this.platform === "win") && this.definitionSource === "gui" && ["health", "begin"].includes(op);
      this.pending.set(id, { resolve, reject, timer, shared });
      const source = shared ? { definitionSource: "gui" } : {};
      try { this.port.postMessage({ ...values, ...source, language: uiLanguage(), op, id }); }
      catch { this.close(t("mail096", "補助プログラムに送信できません。")); }
    });
  }

  close(reason = t("mail097", "接続を終了しました。")) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = reason instanceof Error ? reason : new Error(reason);
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.closeError);
    }
    this.pending.clear();
    this.port.disconnect();
  }

  async scan(bytes, digest, options) {
    let result = await this.request("begin", { size: bytes.length, ...(options ? { scanSettings: options } : {}) });
    if (result.status !== "accepted") throw new Error(result.detail || t("mail098", "検査を開始できません。"));
    let seq = 0;
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      result = await this.request("chunk", {
        seq, data: bytesToBase64(bytes.subarray(offset, offset + CHUNK_BYTES))
      });
      seq++;
      if (result.status !== "accepted" || result.seq !== seq) {
        throw new Error(result.detail || t("mail099", "メールの転送に失敗しました。"));
      }
    }
    result = await this.request("end", { sha256: digest }, this.direct && this.macOS ? 360000 : 225000);
    if (!["clean", "detected", "incomplete", "error", "advisory"].includes(result.status)) {
      throw new Error(t("mail100", "補助プログラムの結果を解釈できません。"));
    }
    if (result.status !== "error" && result.sha256 !== digest) {
      throw new Error(t("mail101", "検査対象の照合に失敗しました。"));
    }
    if (options && JSON.stringify(result.scanSettings) !== JSON.stringify(options)) throw new Error(this.direct ? t("directPolicyMismatch", "指定した検査条件の適用を確認できません。拡張を更新して再検査してください。") : t("scanPolicyMismatch", "指定した検査条件の適用を確認できません。補助プログラムを更新して再検査してください。"));
    return result;
  }
}
