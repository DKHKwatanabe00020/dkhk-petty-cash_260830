/* ==========================================================================
   小口現金レシート入力 (DKHK) - app.js
   カメラ写真 → 内容を手入力(確認/修正) → 画像を縮小してPDF化 → Google Drive保存
   → Google Sheets(スマホから入力)へ1行追記
   ========================================================================== */

// ---- 既定値(初回セットアップ時にこのフォルダ/シートを事前作成済み) -------
const DEFAULT_CONFIG = {
  clientId: "",
  folderId: "1_E_Qb53IBF2dKuejZAJPo7u5EXbBwSzj",   // 画像保存場所 フォルダ
  sheetId: "10WsyCq55kl7itIcS6lS9yekpse46AMcR354hXr1bSzc", // スマホから入力 シート
};

// PDF化する際の画像縮小設定(ファイルサイズを抑えるため)
const IMAGE_MAX_DIMENSION = 1600; // px (長辺をこのサイズまで縮小)
const IMAGE_JPEG_QUALITY = 0.7; // 0〜1 (JPEG再圧縮の品質)

const SCOPES = "https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets";
const CONFIG_KEY = "dkhkPettyCashConfig";

let config = loadConfig();
let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;

// 保留中のレシート項目 (撮影〜保存待ちの間、メモリ上に保持)
// { id, files, previewUrls, status: 'draft'|'review'|'saving'|'saved'|'error',
//   date, shop, desc, amount, direction, noteEdit, errorMessage }
let items = [];
let itemSeq = 0;

// 「複数ページで撮影」モード中、ページを追加し続けている途中の項目(確定するまでは一覧の一番上に「draft」として表示)
let multiPageDraft = null;

// ---------------------------------------------------------------------------
// 起動処理
// ---------------------------------------------------------------------------
window.addEventListener("DOMContentLoaded", () => {
  document.getElementById("cfg-client-id").value = config.clientId || "";
  document.getElementById("cfg-folder-id").value = config.folderId || "";
  document.getElementById("cfg-sheet-id").value = config.sheetId || "";

  document.getElementById("file-input").addEventListener("change", onFilesSelected);
  document.getElementById("btn-open-settings").addEventListener("click", () => showScreen("settings"));
  document.getElementById("btn-back-home").addEventListener("click", () => showScreen("home"));
  document.getElementById("btn-save-settings").addEventListener("click", saveSettingsFromForm);
  document.getElementById("btn-signin").addEventListener("click", () => requestSignIn(true));
  document.getElementById("btn-signout").addEventListener("click", signOut);

  renderItemList();
  updateSignInUi();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch((e) => console.warn("SW登録失敗", e));
  }

  // Google Identity Services のロードを待ってから初期化
  waitForGis().then(() => {
    if (config.clientId) initTokenClient();
  });
});

function waitForGis() {
  return new Promise((resolve) => {
    const check = () => {
      if (window.google && window.google.accounts && window.google.accounts.oauth2) resolve();
      else setTimeout(check, 200);
    };
    check();
  });
}

// ---------------------------------------------------------------------------
// 設定の読み書き
// ---------------------------------------------------------------------------
function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch (e) { /* ignore */ }
  return { ...DEFAULT_CONFIG };
}

function saveConfig() {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}

function saveSettingsFromForm() {
  const newClientId = document.getElementById("cfg-client-id").value.trim();
  const clientIdChanged = newClientId !== config.clientId;

  config.clientId = newClientId;
  config.folderId = document.getElementById("cfg-folder-id").value.trim();
  config.sheetId = document.getElementById("cfg-sheet-id").value.trim();
  saveConfig();

  if (clientIdChanged) {
    accessToken = null;
    tokenClient = null;
    if (config.clientId) initTokenClient();
  }

  showToast("設定を保存しました");
  updateSignInUi();
}

// ---------------------------------------------------------------------------
// 画面切り替え
// ---------------------------------------------------------------------------
function showScreen(name) {
  document.querySelectorAll(".screen").forEach((el) => el.classList.remove("active"));
  document.getElementById(`screen-${name}`).classList.add("active");
}

function showToast(msg, ms = 2600) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), ms);
}

// ---------------------------------------------------------------------------
// Google サインイン (Google Identity Services / トークンクライアント方式)
// バックエンドを使わず、ブラウザだけでアクセストークンを取得する。
// リフレッシュトークンは扱わないため、期限が切れたら再度ボタンを押すだけでよい。
// ---------------------------------------------------------------------------
function initTokenClient() {
  if (!window.google || !config.clientId) return;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: config.clientId,
    scope: SCOPES,
    callback: (resp) => {
      if (resp.error) {
        showToast("サインインに失敗しました: " + resp.error);
        return;
      }
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3300) * 1000;
      updateSignInUi();
      showToast("Googleにサインインしました");
      processReviewQueueAfterSignIn();
    },
  });
}

function requestSignIn(interactive) {
  if (!config.clientId) {
    showToast("先に設定画面でクライアントIDを入力してください");
    showScreen("settings");
    return;
  }
  if (!tokenClient) initTokenClient();
  if (!tokenClient) {
    showToast("Google認証の初期化中です。数秒後にもう一度お試しください");
    return;
  }
  tokenClient.requestAccessToken({ prompt: interactive ? "" : "none" });
}

function signOut() {
  if (accessToken && window.google) {
    google.accounts.oauth2.revoke(accessToken, () => {});
  }
  accessToken = null;
  tokenExpiresAt = 0;
  updateSignInUi();
  showToast("サインアウトしました");
}

function isSignedIn() {
  return !!accessToken && Date.now() < tokenExpiresAt;
}

function updateSignInUi() {
  const ok = isSignedIn();
  document.getElementById("signin-dot").classList.toggle("ok", ok);
  document.getElementById("signin-status").textContent = ok
    ? "Googleにサインイン済み"
    : "Googleに未サインイン(保存時にサインインを求められます)";
  document.getElementById("settings-signin-status").textContent = ok ? "サインイン済み" : "未サインイン";
  document.getElementById("btn-signin").style.display = ok ? "none" : "block";
  document.getElementById("btn-signout").style.display = ok ? "block" : "none";
}

async function ensureSignedIn() {
  if (isSignedIn()) return true;
  return new Promise((resolve) => {
    if (!config.clientId) {
      showToast("先に設定画面でクライアントIDを入力してください");
      showScreen("settings");
      resolve(false);
      return;
    }
    if (!tokenClient) initTokenClient();
    tokenClient.callback = (resp) => {
      if (resp.error) {
        showToast("サインインに失敗しました: " + resp.error);
        resolve(false);
        return;
      }
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3300) * 1000;
      updateSignInUi();
      resolve(true);
    };
    tokenClient.requestAccessToken({ prompt: "" });
  });
}

function processReviewQueueAfterSignIn() {
  // サインイン後に「保存待ち」だったカードがあれば、そのままにしてユーザーの保存操作を待つ
  // (自動保存はしない。必ずユーザーの確認を経てから保存する)
}

// ---------------------------------------------------------------------------
// 画像の受け取り → 手入力フォームを表示
// 「複数ページで撮影」がONの場合は、撮影した写真を1つのレシート(1つのPDF・1行)の
// ページとして積み重ねていく。OFFの場合は、写真1枚=1件のレシートとして即時に確定する。
// ---------------------------------------------------------------------------
function onFilesSelected(e) {
  const files = Array.from(e.target.files || []);
  e.target.value = ""; // 同じファイルを連続選択できるようにリセット
  if (!files.length) return;

  const multiPageMode = document.getElementById("multi-page-toggle").checked;

  if (multiPageMode) {
    if (!multiPageDraft) {
      multiPageDraft = createDraftItem();
      items.unshift(multiPageDraft);
    }
    files.forEach((f) => {
      multiPageDraft.files.push(f);
      multiPageDraft.previewUrls.push(URL.createObjectURL(f));
    });
    renderItemList();
  } else {
    files.forEach((file) => addItem(file));
  }
}

function createDraftItem() {
  return {
    id: ++itemSeq,
    files: [],
    previewUrls: [],
    status: "draft",
  };
}

function addItem(file) {
  const item = {
    id: ++itemSeq,
    files: [file],
    previewUrls: [URL.createObjectURL(file)],
    status: "review",
    date: todayStr(),
    shop: "",
    desc: "",
    amount: "",
    direction: "credit",
    noteEdit: "",
  };
  items.unshift(item);
  renderItemList();
}

function addPageToDraft(item) {
  multiPageDraft = item; // 念のため、対象のdraftにポインタを合わせておく
  document.getElementById("file-input").click();
}

function removeDraftPage(item, index) {
  URL.revokeObjectURL(item.previewUrls[index]);
  item.files.splice(index, 1);
  item.previewUrls.splice(index, 1);
  renderItemList();
}

function finalizeDraft(item) {
  if (!item.files.length) {
    showToast("先に写真を1枚以上撮影してください");
    return;
  }
  item.status = "review";
  item.date = todayStr();
  item.shop = "";
  item.desc = "";
  item.amount = "";
  item.direction = "credit";
  item.noteEdit = "";
  if (multiPageDraft === item) multiPageDraft = null;
  renderItemList();
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// カード一覧の描画
// ---------------------------------------------------------------------------
function renderItemList() {
  const list = document.getElementById("item-list");
  const emptyHint = document.getElementById("empty-hint");
  list.innerHTML = "";

  emptyHint.style.display = items.length ? "none" : "block";

  items.forEach((item) => {
    const card = document.createElement("div");
    card.className = "card";

    if (item.status === "draft") {
      renderDraftCard(card, item);
      list.appendChild(card);
      return;
    }

    const statusLabel = {
      review: "確認待ち",
      saving: "保存中…",
      saved: "保存済み",
      error: "エラー",
    }[item.status];
    const statusClass = { review: "review", saving: "processing", saved: "saved", error: "error" }[item.status];
    const pageBadge = item.files.length > 1 ? `<span class="page-badge">${item.files.length}ページ</span>` : "";

    card.innerHTML = `
      <div class="card-top">
        <div style="position:relative;">
          <img src="${item.previewUrls[0]}" alt="レシート写真" />
          ${pageBadge}
        </div>
        <div style="flex:1;">
          <span class="card-status ${statusClass}">${statusLabel}</span>
          ${item.status === "error" ? `<div style="color:var(--danger);font-size:12px;margin-top:6px;">${escapeHtml(item.errorMessage || "")}</div>` : ""}
        </div>
      </div>
      <div class="field-row">
        <label>日付</label>
        <input type="date" data-field="date" value="${item.date || ""}" ${lockAttr(item)} />
      </div>
      <div class="field-row">
        <label>購入先(取引先名)</label>
        <input type="text" data-field="shop" value="${escapeAttr(item.shop || "")}" placeholder="例: Hong Kong Taxis" ${lockAttr(item)} />
      </div>
      <div class="field-row">
        <label>用途(詳細内容)</label>
        <textarea data-field="desc" placeholder="例: 事務所 to ○○現場" ${lockAttr(item)}>${escapeHtml(item.desc || "")}</textarea>
      </div>
      <div class="field-row">
        <label>金額 (HKD)</label>
        <input type="number" inputmode="decimal" step="0.01" data-field="amount" value="${item.amount || ""}" ${lockAttr(item)} />
      </div>
      <div class="field-row">
        <label>区分</label>
        <div class="direction-toggle">
          <label class="${item.direction === "credit" ? "checked" : ""}">
            <input type="radio" name="dir-${item.id}" data-field="direction" value="credit" ${item.direction === "credit" ? "checked" : ""} ${lockAttr(item)} />
            <span>支出(経費)</span>
          </label>
          <label class="${item.direction === "debit" ? "checked" : ""}">
            <input type="radio" name="dir-${item.id}" data-field="direction" value="debit" ${item.direction === "debit" ? "checked" : ""} ${lockAttr(item)} />
            <span>入金(補充)</span>
          </label>
        </div>
      </div>
      <div class="field-row">
        <label>備考</label>
        <textarea data-field="noteEdit" placeholder="任意">${escapeHtml(item.noteEdit != null ? item.noteEdit : "")}</textarea>
      </div>
      <div class="card-actions">
        <button class="btn btn-primary btn-small" data-action="save" ${item.status === "saving" || item.status === "saved" ? "disabled" : ""}>
          ${item.status === "saved" ? "保存済み ✓" : "この内容で保存"}
        </button>
        <button class="btn btn-danger btn-small" data-action="remove">削除</button>
      </div>
    `;

    // 入力イベント
    card.querySelectorAll("[data-field]").forEach((el) => {
      el.addEventListener("input", (ev) => {
        const field = ev.target.dataset.field;
        if (field === "direction") {
          if (ev.target.checked) item.direction = ev.target.value;
          card.querySelectorAll(".direction-toggle label").forEach((l) => l.classList.remove("checked"));
          ev.target.closest("label").classList.add("checked");
        } else {
          item[field] = ev.target.value;
        }
      });
    });

    card.querySelector('[data-action="save"]').addEventListener("click", () => saveItem(item));
    card.querySelector('[data-action="remove"]').addEventListener("click", () => removeItem(item));

    list.appendChild(card);
  });
}

function renderDraftCard(card, item) {
  card.classList.add("card-draft");
  const thumbs = item.previewUrls
    .map(
      (url, idx) => `
        <div class="draft-thumb">
          <img src="${url}" alt="ページ${idx + 1}" />
          <button type="button" class="draft-thumb-remove" data-remove-page="${idx}" aria-label="このページを削除">×</button>
        </div>`
    )
    .join("");

  card.innerHTML = `
    <div class="draft-header">
      <span class="card-status review">複数ページ撮影中(${item.files.length}ページ)</span>
    </div>
    <div class="draft-thumb-strip">${thumbs || '<span class="empty-hint" style="margin:0;">まだ写真がありません</span>'}</div>
    <div class="card-actions">
      <button class="btn btn-secondary btn-small" data-action="add-page">📷 もう1ページ撮影</button>
      <button class="btn btn-primary btn-small" data-action="finalize">✅ 撮影完了 → 内容を入力</button>
    </div>
  `;

  card.querySelectorAll("[data-remove-page]").forEach((btn) => {
    btn.addEventListener("click", () => removeDraftPage(item, Number(btn.dataset.removePage)));
  });
  card.querySelector('[data-action="add-page"]').addEventListener("click", () => addPageToDraft(item));
  card.querySelector('[data-action="finalize"]').addEventListener("click", () => finalizeDraft(item));
}

function lockAttr(item) {
  return item.status === "saving" || item.status === "saved" ? "disabled" : "";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s);
}

function removeItem(item) {
  items = items.filter((i) => i.id !== item.id);
  (item.previewUrls || []).forEach((url) => URL.revokeObjectURL(url));
  if (multiPageDraft === item) multiPageDraft = null;
  renderItemList();
}

// ---------------------------------------------------------------------------
// 保存処理: PDF化 → Drive アップロード → Sheets へ1行追記
// ---------------------------------------------------------------------------
async function saveItem(item) {
  if (!item.amount || isNaN(parseFloat(item.amount)) || parseFloat(item.amount) <= 0) {
    showToast("金額を正しく入力してください");
    return;
  }
  if (!item.shop) {
    showToast("購入先(取引先名)を入力してください");
    return;
  }
  if (!config.folderId || !config.sheetId) {
    showToast("設定画面で保存先フォルダIDとシートIDを入力してください");
    showScreen("settings");
    return;
  }

  const ok = await ensureSignedIn();
  if (!ok) return;

  item.status = "saving";
  renderItemList();

  try {
    const filename = buildFilename(item);
    const pdfBlob = await imagesToPdfBlob(item.files);
    await uploadPdfToDrive(pdfBlob, filename, config.folderId, accessToken);

    const noteParts = [];
    if (item.noteEdit) noteParts.push(item.noteEdit);
    noteParts.push(`添付:${filename}`);
    const noteCombined = noteParts.join(" ／ ");

    const amountVal = parseFloat(item.amount);
    const row = [
      "", // No. は最終チェック時に採番
      formatDateForSheet(item.date),
      item.shop,
      item.desc || "",
      item.direction === "debit" ? amountVal : "",
      item.direction === "credit" ? amountVal : "",
      "", // 残高は最終チェック時に計算
      noteCombined,
    ];
    await appendRowToSheet(config.sheetId, row, accessToken);

    item.status = "saved";
    showToast("保存しました: " + filename);
  } catch (err) {
    console.error(err);
    item.status = "error";
    item.errorMessage = String((err && err.message) || err);
    showToast("保存に失敗しました。もう一度お試しください");
  }
  renderItemList();
}

function buildFilename(item) {
  const datePart = (item.date || todayStr()).replace(/-/g, "");
  const shopPart = (item.shop || "receipt").replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, "_").slice(0, 30);
  const amountPart = item.amount ? parseFloat(item.amount).toFixed(2) : "0.00";
  return `${datePart}_${shopPart}_${amountPart}_${item.id}.pdf`;
}

function formatDateForSheet(dateStr) {
  // "YYYY-MM-DD" -> "YYYY/M/D" (Sheets が日付として認識しやすい表記)
  const m = (dateStr || todayStr()).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  return `${m[1]}/${parseInt(m[2], 10)}/${parseInt(m[3], 10)}`;
}

async function imagesToPdfBlob(files) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: "pt", compress: true });
  for (let i = 0; i < files.length; i++) {
    const rawDataUrl = await fileToDataUrl(files[i]);
    const compressedDataUrl = await compressImageDataUrl(rawDataUrl, IMAGE_MAX_DIMENSION, IMAGE_JPEG_QUALITY);
    const img = await loadImage(compressedDataUrl);
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const ratio = Math.min(pageW / img.width, pageH / img.height);
    const w = img.width * ratio;
    const h = img.height * ratio;
    if (i > 0) doc.addPage();
    doc.addImage(compressedDataUrl, "JPEG", (pageW - w) / 2, (pageH - h) / 2, w, h);
  }
  return doc.output("blob");
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

// 端末カメラの写真は数MBになることが多いため、PDF化前に縮小・再圧縮してファイルサイズを抑える
function compressImageDataUrl(dataUrl, maxDimension, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > maxDimension || height > maxDimension) {
        const scale = Math.min(maxDimension / width, maxDimension / height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

async function uploadPdfToDrive(blob, filename, folderId, token) {
  const metadata = { name: filename, parents: [folderId], mimeType: "application/pdf" };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("file", blob);

  const res = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }
  );
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Drive保存エラー(${res.status}): ${errText.slice(0, 200)}`);
  }
  return res.json();
}

async function appendRowToSheet(spreadsheetId, rowValues, token) {
  const range = "A:H";
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
    range
  )}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: [rowValues] }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`シート追記エラー(${res.status}): ${errText.slice(0, 200)}`);
  }
  return res.json();
}
