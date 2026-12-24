(() => {
  const FRONTEND_VERSION = "0.9.0";

  const state = {
    version: FRONTEND_VERSION,
    config: {},
    onedriveStatus: { configured: false, signed_in: false },
    rules: { categories: [], learned_rules: [] },
    currentStep: 1,
    ledgerItems: [],        // All extracted rows from Step 1
    workingItems: [],       // All rows (active + excluded) in Step 2-5
    modifiedIds: new Set(), // Track edited rows in Step 2 for batch learning
    focusedStep2Id: null,   // Track focused row in Step 2 for contextual row insert & active highlight
    editingLinkId: null,    // When non-null, Step 3 is editing an existing receipt link in-place
    calendarEvents: {},     // { "YYYY-MM-DD": [{ time, summary, location }] }
    cloudImages: [],
    cloudFolderWebUrl: "",
    cloudImportedMap: {},   // { [remote_path]: { status: "loading"|"loaded"|"error", items: [...] } }
    uploadedImages: [],
    activeImage: null,
    activeImagePages: [],   // All pages if active receipt is multi-page PDF
    viewerZoom: 100,
    checkedItemNos: new Set(),
    receiptLinks: [],       // [{ id, image_id, image_url, filename, item_nos: [5, 7] }]
    lastValidation: null,
    odPollTimer: null,
    draftSaveTimer: null,
    draftRestoring: false,
    preloadRunId: 0,
    odBrowserState: { currentPath: "", parentPath: "", targetInputId: "", pickType: "file" },
  };

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);
  const fmtYen = (n) => {
    const v = Number(n || 0);
    return (v < 0 ? "-¥" : "¥") + Math.abs(v).toLocaleString("ja-JP");
  };
  const todayISO = () => {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };
  const esc = (s) =>
    String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  function toast(msg, type = "info") {
    const div = document.createElement("div");
    div.className = `toast ${type}`;

    const msgSpan = document.createElement("span");
    msgSpan.className = "toast-msg";
    msgSpan.textContent = msg;
    div.appendChild(msgSpan);

    if (type === "error") {
      const actions = document.createElement("span");
      actions.className = "toast-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "toast-btn";
      copyBtn.textContent = "📋 コピー";
      copyBtn.onclick = async () => {
        const report = `[ExpenseApp v${state.version} / Step ${state.currentStep}] ${msg}`;
        try {
          await navigator.clipboard.writeText(report);
          copyBtn.textContent = "コピー済✓";
        } catch {
          copyBtn.textContent = "コピー失敗";
        }
      };

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "toast-btn";
      closeBtn.textContent = "✕";
      closeBtn.onclick = () => div.remove();

      actions.appendChild(copyBtn);
      actions.appendChild(closeBtn);
      div.appendChild(actions);
    }

    $("toast-area").appendChild(div);
    setTimeout(() => {
      if (div.parentNode) div.remove();
    }, type === "error" ? 12000 : 3500);
  }

  function toHalfWidth(str) {
    return String(str ?? "")
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[／]/g, "/")
      .replace(/[－ー―‐]/g, "-")
      .replace(/[．。]/g, ".")
      .replace(/[：]/g, ":")
      .replace(/[　]/g, " ")
      .trim();
  }

  function normalizeDateTimeInput(raw, fallbackIsoDate) {
    const s = toHalfWidth(raw);
    if (!s) return null;

    const fallbackYear =
      fallbackIsoDate && /^\d{4}/.test(fallbackIsoDate)
        ? Number(fallbackIsoDate.slice(0, 4))
        : new Date().getFullYear();

    // Split optional time part (e.g. "2026/10/18 8:30" or "10/18 08:30")
    const parts = s.split(/\s+/);
    let datePart = parts[0];
    let timePart = parts[1] || "";

    // Also support ISO T separator "2026-10-18T08:30"
    if (!timePart && datePart.includes("T")) {
      const tSplit = datePart.split("T");
      datePart = tSplit[0];
      timePart = tSplit[1] || "";
    }

    let y = fallbackYear;
    let m = 0;
    let d = 0;

    let mFull = datePart.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/);
    let mShort = datePart.match(/^(\d{1,2})[\/\-.](\d{1,2})$/);
    let mDigits8 = datePart.match(/^(\d{4})(\d{2})(\d{2})$/);
    let mDigits4 = datePart.match(/^(\d{2})(\d{2})$/);

    if (mFull) {
      y = Number(mFull[1]);
      m = Number(mFull[2]);
      d = Number(mFull[3]);
    } else if (mShort) {
      m = Number(mShort[1]);
      d = Number(mShort[2]);
    } else if (mDigits8) {
      y = Number(mDigits8[1]);
      m = Number(mDigits8[2]);
      d = Number(mDigits8[3]);
    } else if (mDigits4) {
      m = Number(mDigits4[1]);
      d = Number(mDigits4[2]);
    } else {
      return null;
    }

    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const isoDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

    let normTime = "";
    if (timePart) {
      const tm = timePart.match(/^(\d{1,2}):(\d{1,2})/);
      if (tm) {
        const hh = Number(tm[1]);
        const mm = Number(tm[2]);
        if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
          normTime = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
        }
      }
    }

    return {
      date: isoDate,
      time: normTime,
      datetime_display: normTime ? `${isoDate} ${normTime}` : isoDate,
      datetime_iso: normTime ? `${isoDate}T${normTime}` : `${isoDate}T00:00`,
    };
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = `エラー (${res.status})`;
      try {
        const data = await res.json();
        if (data.detail) msg = data.detail;
      } catch {}
      throw new Error(msg);
    }
    return res.json();
  }

  // ---------- Navigation ----------
  function getActiveItems() {
    return state.workingItems.filter((w) => !w.excluded);
  }

  function updateDictCountPill(rulesObj) {
    const r = rulesObj || state.rules || {};
    const total = (r.learned_rules || []).length + (r.keyword_rules || []).length;
    $("learned-count-pill").textContent = String(total);
  }

  function goToStep(step) {
    if (step >= 2 && state.ledgerItems.length > 0) {
      syncWorkingItemsFromStep1();
    }
    state.currentStep = step;
    document.querySelectorAll(".step-tab").forEach((el) => {
      el.classList.toggle("active", Number(el.dataset.step) === step);
    });
    document.querySelectorAll(".step-panel").forEach((el) => {
      el.classList.toggle("active", el.id === `step-${step}`);
    });

    if (step === 1 && state.ledgerItems.length > 0) {
      renderStep1Table();
    }
    if (step === 2) {
      renderStep2();
      loadCalendarEventsForWorkingItems(false);
    }
    if (step === 3) {
      renderStep3Items();
      renderReceiptLinks();
      refreshReceiptGalleries();
    }
    if (step === 4) runValidation();
    if (step === 5) renderStep5Summary();
    scheduleDraftSave();
  }

  // ---------- Work-in-Progress Draft Save / Auto-Restore ----------
  function buildDraftPayload() {
    return {
      currentStep: state.currentStep,
      meta: {
        creator: $("meta-creator").value,
        applicant: $("meta-applicant").value,
        department: $("meta-department").value,
        appDate: $("meta-app-date").value,
        creationDate: $("export-creation-date").value,
        odLedgerPath: $("od-ledger-path").value,
        ledgerSheet: $("ledger-sheet").value,
        ledgerDebit: $("ledger-debit").value,
        filterStart: $("filter-start").value,
        filterEnd: $("filter-end").value,
        odOutputDir: $("export-od-dir").value,
        uploadToOneDrive: $("export-upload-onedrive").checked,
      },
      ledgerItems: state.ledgerItems,
      workingItems: state.workingItems,
      modifiedIds: [...state.modifiedIds],
      receiptLinks: state.receiptLinks,
      calendarEvents: state.calendarEvents,
    };
  }

  function updateDraftPill(savedAtISO) {
    const pill = $("draft-status-pill");
    if (!pill) return;
    if (!savedAtISO) {
      pill.textContent = "未保存";
      return;
    }
    const hhmm = savedAtISO.includes("T") ? savedAtISO.split("T")[1].slice(0, 5) : savedAtISO;
    pill.textContent = `済 ${hhmm}`;
  }

  function scheduleDraftSave() {
    if (state.draftRestoring) return;
    if (!state.ledgerItems.length && !state.workingItems.length) return;
    if (state.draftSaveTimer) clearTimeout(state.draftSaveTimer);
    state.draftSaveTimer = setTimeout(() => {
      saveDraftNow(true);
    }, 1200);
  }

  async function saveDraftNow(silent = false) {
    try {
      const res = await api("/api/draft", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ draft: buildDraftPayload() }),
      });
      updateDraftPill(res.saved_at);
      if (!silent) toast("作業途中状態を保存しました", "success");
    } catch (err) {
      if (!silent) toast(`途中保存エラー: ${err.message}`, "error");
    }
  }

  async function restoreDraftIfExists() {
    try {
      const res = await api("/api/draft");
      if (!res.exists || !res.draft) return false;
      const d = res.draft;
      state.draftRestoring = true;

      if (d.meta) {
        if (d.meta.creator) $("meta-creator").value = d.meta.creator;
        if (d.meta.applicant) $("meta-applicant").value = d.meta.applicant;
        if (d.meta.department) $("meta-department").value = d.meta.department;
        if (d.meta.appDate) $("meta-app-date").value = d.meta.appDate;
        if (d.meta.creationDate) $("export-creation-date").value = d.meta.creationDate;
        if (d.meta.odLedgerPath) $("od-ledger-path").value = d.meta.odLedgerPath;
        if (d.meta.ledgerSheet) $("ledger-sheet").value = d.meta.ledgerSheet;
        if (d.meta.ledgerDebit) $("ledger-debit").value = d.meta.ledgerDebit;
        if (d.meta.filterStart) $("filter-start").value = d.meta.filterStart;
        if (d.meta.filterEnd) $("filter-end").value = d.meta.filterEnd;
        if (d.meta.odOutputDir) $("export-od-dir").value = d.meta.odOutputDir;
        if (typeof d.meta.uploadToOneDrive === "boolean") {
          $("export-upload-onedrive").checked = d.meta.uploadToOneDrive;
        }
      }

      state.ledgerItems = Array.isArray(d.ledgerItems) ? d.ledgerItems : [];
      state.workingItems = Array.isArray(d.workingItems) ? d.workingItems : [];
      state.modifiedIds = new Set(Array.isArray(d.modifiedIds) ? d.modifiedIds : []);
      state.receiptLinks = Array.isArray(d.receiptLinks) ? d.receiptLinks : [];
      state.calendarEvents = d.calendarEvents && typeof d.calendarEvents === "object" ? d.calendarEvents : {};

      updateFilenamePreview();
      updateDraftPill(res.saved_at);
      if (state.ledgerItems.length) renderStep1Table();

      const targetStep = Number(d.currentStep || 1);
      goToStep(targetStep);
      state.draftRestoring = false;

      const activeCnt = getActiveItems().length;
      toast(`前回の作業途中状態を復元しました（Step ${targetStep}・明細 ${activeCnt} 件）`, "success");
      return true;
    } catch {
      state.draftRestoring = false;
      return false;
    }
  }

  async function resetDraftSession() {
    if (!confirm("保存されている作業途中状態をクリアして、最初からやり直しますか？\n（学習辞書や OneDrive 設定は消えません）")) {
      return;
    }
    try {
      await api("/api/draft", { method: "DELETE" });
    } catch {}
    state.ledgerItems = [];
    state.workingItems = [];
    state.modifiedIds.clear();
    state.receiptLinks = [];
    state.checkedItemNos.clear();
    state.activeImage = null;
    state.activeImagePages = [];
    updateDraftPill("");
    renderStep1Table();
    goToStep(1);
    toast("作業状態をリセットしました");
  }

  function syncWorkingItemsFromStep1() {
    if (state.workingItems.length === 0) {
      state.workingItems = state.ledgerItems.map((item) => ({
        ...item,
        datetime_display: item.datetime_display || item.date,
        source_date: item.date,
        source_datetime: item.datetime_display || item.date,
        excluded: !item.selected,
      }));
      return;
    }
    // Keep existing order and user edits, but sync selection/exclusion status from Step 1
    const ledgerById = new Map(state.ledgerItems.map((i) => [i.id, i]));
    const updated = state.workingItems.map((w) => {
      const src = ledgerById.get(w.id);
      if (src) return { ...w, excluded: !src.selected };
      return w;
    });
    const existingIds = new Set(updated.map((w) => w.id));
    state.ledgerItems.forEach((item) => {
      if (!existingIds.has(item.id)) {
        updated.push({
          ...item,
          datetime_display: item.datetime_display || item.date,
          source_date: item.date,
          source_datetime: item.datetime_display || item.date,
          excluded: !item.selected,
        });
      }
    });
    reorderWorkingItems(updated);
  }

  function buildGoogleCalendarDayUrl(isoDate) {
    const base = (state.config.google_calendar_url || "https://calendar.google.com/calendar/u/0/r").replace(/\/+$/, "");
    if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return base;
    const [y, m, d] = isoDate.split("-").map((s) => Number(s));
    if (base.includes("calendar.google.com")) {
      const root = base.replace(/\/(day|week|month|agenda)(\/.*)?$/, "");
      return `${root}/day/${y}/${m}/${d}`;
    }
    return base;
  }

  function reorderWorkingItems(newOrderItems) {
    // Remap receiptLinks & checkedItemNos based on ACTIVE (non-excluded) sequential No. 1..N
    const oldActive = state.workingItems.filter((w) => !w.excluded);
    const newActive = newOrderItems.filter((w) => !w.excluded);
    const oldNoById = new Map(oldActive.map((it, idx) => [it.id, idx + 1]));
    const newNoById = new Map(newActive.map((it, idx) => [it.id, idx + 1]));
    const oldToNew = new Map();
    oldNoById.forEach((oldNo, id) => {
      const newNo = newNoById.get(id);
      if (newNo) oldToNew.set(oldNo, newNo);
    });

    state.workingItems = newOrderItems;
    state.receiptLinks = state.receiptLinks
      .map((link) => ({
        ...link,
        item_nos: link.item_nos
          .map((n) => oldToNew.get(n))
          .filter(Boolean)
          .sort((a, b) => a - b),
      }))
      .filter((link) => link.item_nos.length > 0);
    state.checkedItemNos = new Set(
      [...state.checkedItemNos].map((n) => oldToNew.get(n)).filter(Boolean)
    );
  }

  // ---------- Filename Preview ----------
  function updateFilenamePreview() {
    const creator = ($("meta-creator").value || "川端").trim();
    const cDate = ($("export-creation-date").value || todayISO()).replaceAll("-", "");
    $("filename-preview").textContent = `${cDate}_${creator}_経費精算書.xlsx`;
  }

  // ---------- Initial Load ----------
  async function init() {
    const today = todayISO();
    $("meta-app-date").value = today;
    $("export-creation-date").value = today;

    try {
      const [meta, rules] = await Promise.all([api("/api/meta"), api("/api/rules")]);
      state.version = meta.version;
      state.config = meta.config;
      state.onedriveStatus = meta.onedrive_status || { configured: false, signed_in: false };
      state.rules = rules;

      $("version-badge").textContent = `v${state.version}`;
      updateDictCountPill(rules);

      if (meta.version !== FRONTEND_VERSION) {
        const warn = $("version-mismatch-banner");
        warn.classList.remove("hidden");
        warn.innerHTML = `
          <div><strong>⚠️ サーバーが古いバージョン（v${esc(meta.version)}）のまま起動しています！</strong>（画面は v${FRONTEND_VERSION}）<br />
          開いている黒いコマンド画面を閉じて <code>start.bat</code> を起動し直してからページを再読み込みしてください。</div>
        `;
      }

      applyConfigToUI(meta.config);
      renderOneDriveAuthUI();
      renderCategoryHelpers();
      updateFilenamePreview();

      const restored = await restoreDraftIfExists();
      if (!restored && state.onedriveStatus.signed_in && meta.config.onedrive_reports_dir) {
        checkPreviousReports(true);
      }
    } catch (err) {
      toast(`初期化エラー: ${err.message}`, "error");
    }
  }

  function applyConfigToUI(cfg) {
    $("meta-creator").value = cfg.creator_name || "川端";
    $("meta-applicant").value = cfg.applicant_name || "冯熙";
    $("meta-department").value = cfg.department || "天山アルテック大阪事務所";
    $("od-ledger-path").value = cfg.onedrive_ledger_path || "";
    $("ledger-sheet").value = cfg.ledger_sheet || "记账_日元";
    $("ledger-debit").value = cfg.default_debit_filter || "应收账款 天山アルテック";
    $("export-od-dir").value = cfg.onedrive_output_dir || cfg.onedrive_reports_dir || "";
    $("checklist-addressee").textContent = cfg.receipt_addressee || "天山アルテック株式会社";
  }

  function switchLedgerTab(tabName) {
    document.querySelectorAll("[data-ledger-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.ledgerTab === tabName)
    );
    ["onedrive", "upload"].forEach((t) => {
      const el = $(`ledger-tab-${t}`);
      if (el) el.classList.toggle("active", t === tabName);
    });
  }

  // ---------- OneDrive Graph API Auth & Browser ----------
  function renderOneDriveAuthUI() {
    const st = state.onedriveStatus || {};
    const step1Bar = $("od-step1-auth-bar");
    const cfgBar = $("cfg-od-status");
    const codeBox = $("od-device-code-box");

    let html = "";
    if (!st.configured) {
      html = `
        <div><strong>OneDrive クラウド未設定：</strong> 右上の「⚙️ OneDrive・基本設定」で Azure Client ID を登録するとクラウドから直接読み込めます。</div>
        <button class="btn btn-secondary btn-sm" data-open-settings-inline>⚙️ 設定を開く</button>
      `;
      if (codeBox) codeBox.classList.add("hidden");
    } else if (st.signed_in) {
      const who = st.account?.name || st.account?.username || "サインイン済";
      html = `
        <div>✅ <strong>OneDrive クラウド接続中：</strong> ${esc(who)}</div>
        <button class="btn btn-ghost btn-sm" data-od-logout>サインアウト</button>
      `;
      if (codeBox) codeBox.classList.add("hidden");
    } else {
      html = `
        <div>☁️ <strong>OneDrive 未サインイン</strong>${st.last_error ? `（前回エラー: ${esc(st.last_error)}）` : ""}</div>
        <button class="btn btn-primary btn-sm" data-od-login>🔑 Microsoft にサインイン</button>
      `;
    }

    if (step1Bar) step1Bar.innerHTML = html;
    if (cfgBar) cfgBar.innerHTML = html;

    document.querySelectorAll("[data-open-settings-inline]").forEach((b) => (b.onclick = openSettingsModal));
    document.querySelectorAll("[data-od-login]").forEach((b) => (b.onclick = startOneDriveLogin));
    document.querySelectorAll("[data-od-logout]").forEach((b) => (b.onclick = logoutOneDrive));

    if (st.pending_login && st.user_code && codeBox) {
      codeBox.classList.remove("hidden");
      codeBox.innerHTML = `
        <div>
          <div><strong>サインイン用コードを入力してください：</strong> <span class="device-code-value">${esc(st.user_code)}</span></div>
          <div class="hint">下のボタンを押すとコードをコピーして Microsoft の認証ページが開きます（完了まで自動待機中...）</div>
        </div>
        <button id="btn-copy-open-devicelogin" class="btn btn-primary btn-sm">📋 コードをコピーして認証ページを開く</button>
      `;
      const btn = $("btn-copy-open-devicelogin");
      if (btn) {
        btn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(st.user_code);
            toast(`コード ${st.user_code} をコピーしました`, "success");
          } catch {}
          window.open(st.verification_uri || "https://microsoft.com/devicelogin", "_blank", "noopener");
        };
      }
    }
  }

  async function startOneDriveLogin() {
    try {
      const res = await api("/api/onedrive/login/start", { method: "POST" });
      state.onedriveStatus = {
        configured: true,
        signed_in: false,
        pending_login: true,
        user_code: res.user_code,
        verification_uri: res.verification_uri,
        message: res.message,
      };
      renderOneDriveAuthUI();
      $("settings-modal").classList.add("hidden");
      switchLedgerTab("onedrive");
      toast(`認証コード ${res.user_code} を発行しました。認証ページで入力してください`, "info");

      if (state.odPollTimer) clearInterval(state.odPollTimer);
      state.odPollTimer = setInterval(async () => {
        try {
          const st = await api("/api/onedrive/status");
          state.onedriveStatus = st;
          renderOneDriveAuthUI();
          if (st.signed_in) {
            clearInterval(state.odPollTimer);
            state.odPollTimer = null;
            toast("OneDrive にサインインしました！", "success");
          } else if (!st.pending_login) {
            clearInterval(state.odPollTimer);
            state.odPollTimer = null;
            if (st.last_error) toast(`サインイン失敗: ${st.last_error}`, "error");
          }
        } catch {}
      }, 2500);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function logoutOneDrive() {
    await api("/api/onedrive/logout", { method: "POST" });
    state.onedriveStatus = {
      configured: Boolean(state.config.onedrive_client_id),
      signed_in: false,
      pending_login: false,
    };
    renderOneDriveAuthUI();
    toast("OneDrive からサインアウトしました");
  }

  async function openOneDriveBrowser(targetInputId, pickType = "file") {
    if (!state.onedriveStatus?.signed_in) {
      toast("先に OneDrive にサインインしてください", "error");
      return;
    }
    state.odBrowserState = { currentPath: "", parentPath: "", targetInputId, pickType };
    $("od-browser-modal").classList.remove("hidden");
    $("btn-od-select-folder").classList.toggle("hidden", pickType !== "folder");
    await loadOneDriveFolder("");
  }

  async function loadOneDriveFolder(path) {
    const tbody = $("od-browser-tbody");
    tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">読み込み中...</td></tr>`;
    try {
      const res = await api(`/api/onedrive/browse?path=${encodeURIComponent(path)}`);
      state.odBrowserState.currentPath = res.current_path;
      state.odBrowserState.parentPath = res.parent_path;
      $("od-browser-path").textContent = "/" + (res.current_path || "");
      $("btn-od-up").disabled = !res.current_path;

      if (!res.entries.length) {
        tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">このフォルダは空です</td></tr>`;
        return;
      }

      tbody.innerHTML = res.entries
        .map((e) => {
          const dt = e.last_modified ? e.last_modified.slice(0, 16).replace("T", " ") : "";
          if (e.is_folder) {
            return `
              <tr>
                <td><button class="btn btn-ghost btn-sm" data-od-open="${esc(e.path)}">📁 ${esc(e.name)}</button></td>
                <td>フォルダ</td>
                <td>${esc(dt)}</td>
                <td>${state.odBrowserState.pickType === "folder" ? `<button class="btn btn-primary btn-sm" data-od-choose="${esc(e.path)}">選択</button>` : ""}</td>
              </tr>
            `;
          }
          return `
            <tr>
              <td>📄 ${esc(e.name)}</td>
              <td>ファイル</td>
              <td>${esc(dt)}</td>
              <td>${state.odBrowserState.pickType === "file" ? `<button class="btn btn-primary btn-sm" data-od-choose="${esc(e.path)}">選択</button>` : ""}</td>
            </tr>
          `;
        })
        .join("");

      tbody.querySelectorAll("[data-od-open]").forEach((btn) => {
        btn.onclick = () => loadOneDriveFolder(btn.dataset.odOpen);
      });
      tbody.querySelectorAll("[data-od-choose]").forEach((btn) => {
        btn.onclick = () => {
          const input = $(state.odBrowserState.targetInputId);
          if (input) input.value = btn.dataset.odChoose;
          $("od-browser-modal").classList.add("hidden");
          toast(`選択しました: ${btn.dataset.odChoose}`, "success");
        };
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">${esc(err.message)}</td></tr>`;
    }
  }

  function renderCategoryHelpers() {
    const dl = $("category-datalist");
    const bar = $("category-notes-bar");
    dl.innerHTML = "";
    bar.innerHTML = "";

    const addresseeChip = document.createElement("div");
    addresseeChip.className = "note-chip";
    addresseeChip.innerHTML = `<strong>紙領収書宛名:</strong> ${esc(state.config.receipt_addressee || "天山アルテック株式会社")}`;
    bar.appendChild(addresseeChip);

    (state.rules.categories || []).forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c.name;
      dl.appendChild(opt);
      if (c.note && (c.name === "実験用品" || c.note.includes("要確認"))) {
        const chip = document.createElement("div");
        chip.className = "note-chip";
        chip.innerHTML = `<strong>${esc(c.name)}:</strong> ${esc(c.note)}`;
        bar.appendChild(chip);
      }
    });
  }

  // ---------- Step 1: Previous Reports & Ledger Load ----------
  async function checkPreviousReports(silent = false) {
    try {
      if (!state.onedriveStatus?.signed_in) {
        if (!silent) toast("先に OneDrive にサインインしてください");
        return;
      }
      const res = await api("/api/onedrive/reports/previous");
      const banner = $("prev-report-banner");
      if (!res.found) {
        banner.classList.add("hidden");
        if (!silent) toast("OneDrive の過去精算書フォルダが未設定か、対象ファイルが見つかりませんでした");
        return;
      }
      banner.classList.remove("hidden");
      banner.innerHTML = `
        <div>
          <strong>前回精算書を検出（OneDrive）：</strong> ${esc(res.latest_report_name)}
          ${res.last_expense_date ? `（最終明細日：<code>${esc(res.last_expense_date)}</code> → おすすめ開始日：<code>${esc(res.suggested_start_date)}</code>）` : ""}
        </div>
        ${res.suggested_start_date ? `<button id="btn-apply-suggested-range" class="btn btn-primary btn-sm">この期間を適用</button>` : ""}
      `;
      const applyBtn = $("btn-apply-suggested-range");
      if (applyBtn) {
        applyBtn.onclick = () => {
          $("filter-start").value = res.suggested_start_date;
          $("filter-end").value = res.suggested_end_date || todayISO();
          toast("前回の翌日〜本日を期間に設定しました", "success");
        };
      }
    } catch (err) {
      if (!silent) toast(err.message, "error");
    }
  }

  function applyLoadedLedgerData(data) {
    state.ledgerItems = data.items || [];
    state.workingItems = [];
    state.modifiedIds.clear();
    state.receiptLinks = [];
    state.checkedItemNos.clear();

    const dl = $("debit-options");
    dl.innerHTML = "";
    (data.debit_options || []).forEach((optVal) => {
      const opt = document.createElement("option");
      opt.value = optVal;
      dl.appendChild(opt);
    });

    renderStep1Table();
    scheduleDraftSave();
    toast(`${data.total_extracted} 件を昇順で読み込みました（元ファイル未変更）`, "success");
  }

  async function loadLedger() {
    const ledgerPath = $("od-ledger-path").value.trim();
    const sheetName = $("ledger-sheet").value.trim() || "记账_日元";
    const debitFilter = $("ledger-debit").value.trim();
    const startDate = $("filter-start").value || null;
    const endDate = $("filter-end").value || null;

    if (!ledgerPath) {
      toast("OneDrive 上の仕訳帳パスを選択または入力してください", "error");
      return;
    }

    const btn = $("btn-load-ledger-od");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "読み込み中...";
    try {
      const data = await api("/api/ledger/load", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ledger_path: ledgerPath,
          sheet_name: sheetName,
          debit_filter: debitFilter,
          start_date: startDate,
          end_date: endDate,
        }),
      });
      applyLoadedLedgerData(data);
    } catch (err) {
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  async function uploadLedgerFile(file) {
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    fd.append("sheet_name", $("ledger-sheet").value.trim() || "记账_日元");
    fd.append("debit_filter", $("ledger-debit").value.trim());
    if ($("filter-start").value) fd.append("start_date", $("filter-start").value);
    if ($("filter-end").value) fd.append("end_date", $("filter-end").value);

    try {
      const data = await api("/api/ledger/upload", { method: "POST", body: fd });
      applyLoadedLedgerData(data);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderStep1Table() {
    const tbody = $("step1-tbody");
    if (!state.ledgerItems.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">該当する仕訳が見つかりませんでした（借方フィルタや期間を確認してください）。</td></tr>`;
      updateStep1KPI();
      return;
    }

    tbody.innerHTML = state.ledgerItems
      .map((item) => {
        const badges = [];
        if (item.flags.includes("zero_amount")) badges.push(`<span class="badge badge-neutral">0円自動除外</span>`);
        if (item.flags.includes("internal_transfer")) badges.push(`<span class="badge badge-warn">月末精算/戻し候補</span>`);
        if (item.flags.includes("refund_pair")) {
          badges.push(
            `<span class="badge badge-danger">取消/返金ペア</span> <button class="btn btn-ghost btn-sm" data-exclude-pair="${esc(item.id)}">ペア除外</button>`
          );
        } else if (item.flags.includes("negative_amount")) {
          badges.push(`<span class="badge badge-danger">マイナス金額</span>`);
        }

        const rowClass = !item.selected
          ? "row-dimmed"
          : item.flags.includes("refund_pair") || item.flags.includes("negative_amount")
          ? "row-warn"
          : "";

        return `
          <tr class="${rowClass}">
            <td><input type="checkbox" data-toggle-ledger="${esc(item.id)}" ${item.selected ? "checked" : ""} /></td>
            <td style="white-space:nowrap;">${esc(item.datetime_display || item.date)}</td>
            <td>${esc(item.location)}</td>
            <td>${esc(item.summary)}</td>
            <td><span class="badge badge-neutral">${esc(item.credit || "-")}</span></td>
            <td class="num">${fmtYen(item.amount)}</td>
            <td>${badges.join(" ") || `<span class="badge badge-info">${esc(item.category || "要確認")}</span>`}</td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("[data-toggle-ledger]").forEach((cb) => {
      cb.onchange = () => {
        const item = state.ledgerItems.find((i) => i.id === cb.dataset.toggleLedger);
        if (item) {
          item.selected = cb.checked;
          renderStep1Table();
        }
      };
    });

    tbody.querySelectorAll("[data-exclude-pair]").forEach((btn) => {
      btn.onclick = () => {
        const item = state.ledgerItems.find((i) => i.id === btn.dataset.excludePair);
        if (!item) return;
        item.selected = false;
        if (item.refund_pair_id) {
          const pair = state.ledgerItems.find((i) => i.id === item.refund_pair_id);
          if (pair) pair.selected = false;
        }
        renderStep1Table();
        toast("取消/返金ペアをまとめて対象外にしました");
      };
    });

    updateStep1KPI();
  }

  function updateStep1KPI() {
    const sel = state.ledgerItems.filter((i) => i.selected);
    const total = sel.reduce((acc, i) => acc + Number(i.amount || 0), 0);
    $("kpi-selected-count").textContent = `${sel.length} 件`;
    $("kpi-selected-total").textContent = fmtYen(total);
  }

  // ---------- Step 2: Category & Learning Dictionary + iCal Events ----------
  let dragSrcIndex = null;

  function renderCalChipsHTML(isoDate) {
    const events = state.calendarEvents[isoDate] || [];
    if (!events.length) return "";
    return events
      .slice(0, 5)
      .map((ev) => {
        const label = ev.time && ev.time !== "終日" ? `${ev.time} ${ev.summary}` : ev.summary;
        return `<button type="button" class="cal-chip" data-cal-insert="${esc(ev.summary)}" title="クリックして備考に追加（${esc(label)}${ev.location ? " / " + esc(ev.location) : ""}）">＋ ${esc(label)}</button>`;
      })
      .join("");
  }

  function updateRowCalChips(tr, isoDate) {
    const container = tr.querySelector("[data-cal-chips]");
    if (!container) return;
    container.innerHTML = renderCalChipsHTML(isoDate);
    wireCalChipClicks(tr);
  }

  function wireCalChipClicks(tr) {
    const id = tr.dataset.itemId;
    const item = state.workingItems.find((w) => w.id === id);
    if (!item) return;
    tr.querySelectorAll("[data-cal-insert]").forEach((chip) => {
      chip.onclick = () => {
        const text = chip.dataset.calInsert || "";
        const remarksInput = tr.querySelector('[data-field="remarks"]');
        if (!remarksInput) return;
        const cur = remarksInput.value.trim();
        const next = cur ? (cur.includes(text) ? cur : `${cur} / ${text}`) : text;
        remarksInput.value = next;
        item.remarks = next;
        state.modifiedIds.add(id);
        const learnBtn = tr.querySelector("[data-learn-row]");
        if (learnBtn) {
          learnBtn.classList.remove("btn-ghost");
          learnBtn.classList.add("btn-primary");
        }
      };
    });
  }

  async function loadCalendarEventsForWorkingItems(forceRefresh = false) {
    if (!state.config.google_calendar_ical_url) {
      if (forceRefresh) {
        toast("「⚙️ 設定」で Google カレンダー非公開 iCal URL（.ics）を登録してください");
      }
      return;
    }
    const dates = getActiveItems()
      .map((i) => i.date)
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || ""))
      .sort();
    if (!dates.length) return;

    try {
      const res = await api(
        `/api/calendar/events?start_date=${dates[0]}&end_date=${dates[dates.length - 1]}&refresh=${forceRefresh ? "true" : "false"}`
      );
      if (res.configured) {
        state.calendarEvents = { ...state.calendarEvents, ...(res.events_by_date || {}) };
        document.querySelectorAll("#step2-tbody tr[data-item-id]").forEach((tr) => {
          const item = state.workingItems.find((w) => w.id === tr.dataset.itemId);
          if (item) updateRowCalChips(tr, item.date);
        });
        if (forceRefresh) {
          toast(`Google カレンダーの予定を ${res.total_events} 件取得しました`, "success");
        }
      }
    } catch (err) {
      if (forceRefresh) toast(err.message, "error");
    }
  }

  function toggleItemExcluded(itemId, excludedFlag) {
    const nextItems = state.workingItems.map((w) =>
      w.id === itemId ? { ...w, excluded: excludedFlag } : w
    );
    const ledgerMatch = state.ledgerItems.find((i) => i.id === itemId);
    if (ledgerMatch) ledgerMatch.selected = !excludedFlag;
    reorderWorkingItems(nextItems);
    renderStep2();
    scheduleDraftSave();
    toast(excludedFlag ? "明細を除外しました（いつでも「↩ 復元」で戻せます）" : "明細を復元しました", "success");
  }

  function moveWorkingItem(idx, delta, focusFieldOrAttr = null) {
    // Move active item to the previous/next active slot (skipping hidden excluded rows smoothly)
    const showExcluded = $("toggle-show-excluded") ? $("toggle-show-excluded").checked : true;
    let targetIdx = idx + delta;
    while (
      targetIdx >= 0 &&
      targetIdx < state.workingItems.length &&
      !showExcluded &&
      state.workingItems[targetIdx].excluded
    ) {
      targetIdx += delta;
    }
    if (targetIdx < 0 || targetIdx >= state.workingItems.length) return;

    const itemId = state.workingItems[idx].id;
    state.focusedStep2Id = itemId;
    const copy = [...state.workingItems];
    const [moved] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, moved);
    reorderWorkingItems(copy);
    renderStep2();
    scheduleDraftSave();

    focusAndRevealStep2Row(itemId, focusFieldOrAttr, true);
  }

  function focusAndRevealStep2Row(itemId, focusSelector = null, flash = false) {
    requestAnimationFrame(() => {
      const movedRow = document.querySelector(`#step2-tbody tr[data-item-id="${CSS.escape(itemId)}"]`);
      if (!movedRow) return;
      movedRow.classList.add("row-active");
      if (flash) {
        movedRow.classList.remove("row-moved-flash");
        void movedRow.offsetWidth;
        movedRow.classList.add("row-moved-flash");
      }
      if (focusSelector) {
        const el = movedRow.querySelector(focusSelector);
        if (el) el.focus({ preventScroll: true });
      }
      movedRow.scrollIntoView({ block: "center", behavior: "auto" });
    });
  }

  function insertManualRowAt(insertIdx, baseDateStr = null) {
    const d = baseDateStr || todayISO();
    const newItem = {
      id: `manual_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      is_manual: true,
      excluded: false,
      date: d,
      datetime_display: d,
      datetime_iso: `${d}T00:00`,
      location: "",
      summary: "",
      category: "出張旅費",
      payee: "",
      remarks: "",
      has_receipt: "有",
      receipt_type: "paper",
      amount: 0,
      confidence: "unknown",
      match_reason: "手動追加",
    };
    const copy = [...state.workingItems];
    const safeIdx = Math.max(0, Math.min(copy.length, insertIdx));
    copy.splice(safeIdx, 0, newItem);
    state.focusedStep2Id = newItem.id;
    reorderWorkingItems(copy);
    renderStep2();
    scheduleDraftSave();
    focusAndRevealStep2Row(newItem.id, '[data-field="remarks"]', true);
    toast("明細行を追加しました（Alt+Enter で直下に追加できます）", "success");
  }

  function autoMoveRowByDate(itemId, focusSelector = null) {
    const idx = state.workingItems.findIndex((w) => w.id === itemId);
    if (idx < 0) return;
    const item = state.workingItems[idx];
    const key = item.datetime_display || item.date || "";
    const copy = [...state.workingItems];
    copy.splice(idx, 1);

    let insertAt = copy.findIndex((w) => (w.datetime_display || w.date || "") > key);
    if (insertAt === -1) insertAt = copy.length;
    if (insertAt === idx) return;

    copy.splice(insertAt, 0, item);
    state.focusedStep2Id = itemId;
    reorderWorkingItems(copy);
    renderStep2();
    scheduleDraftSave();

    const newActiveNo = getActiveItems().findIndex((w) => w.id === itemId) + 1;
    focusAndRevealStep2Row(itemId, focusSelector, true);
    if (newActiveNo > 0) {
      toast(`日付順の位置（No.${newActiveNo}）へ移動しました`);
    }
  }

  // ---------- AI Agent Copy Helpers ----------
  function formatExpenseItemLine(item, no, statusLabel = "") {
    const dt = item.datetime_display || item.date || "";
    const kind = item.receipt_type === "electronic" ? "電子" : item.receipt_type === "paper" ? "紙" : "無";
    const parts = [
      `No.${no}`,
      `日時: ${dt}`,
      `内容: ${item.category || "-"}`,
      `支払先: ${item.payee || "-"}`,
      item.location ? `仕訳帳の場所: ${item.location}` : "",
      item.remarks ? `備考: ${item.remarks}` : "",
      `金額: ${fmtYen(item.amount)}`,
      item.credit ? `支払方法: ${item.credit}` : "",
      `証憑種別: ${kind}`,
      statusLabel ? `状態: ${statusLabel}` : "",
    ].filter(Boolean);
    return parts.join(" | ");
  }

  async function copyTextToClipboard(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(successMsg, "success");
    } catch {
      toast("クリップボードへのコピーに失敗しました", "error");
    }
  }

  function copyExpenseTableForAI(onlyUnlinked = false) {
    const active = getActiveItems();
    const linkedMap = getLinkedNosMap();
    const lines = [];
    active.forEach((item, idx) => {
      const no = idx + 1;
      const isPaper = item.has_receipt === "有" && item.receipt_type === "paper";
      const isNone = item.has_receipt === "無" || item.receipt_type === "none";
      const links = linkedMap.get(no) || [];
      let status = "未紐づけ";
      if (isNone) status = "不要";
      else if (isPaper) status = "紙";
      else if (links.length >= 1) status = "画像済";

      if (onlyUnlinked && status !== "未紐づけ") return;
      lines.push(formatExpenseItemLine(item, no, status));
    });

    if (!lines.length) {
      toast(onlyUnlinked ? "未紐づけの明細はありません" : "コピーする明細がありません");
      return;
    }
    const header = onlyUnlinked
      ? `【未紐づけ領収書リスト（${lines.length}件）】`
      : `【経費明細一覧（${lines.length}件）】`;
    copyTextToClipboard(`${header}\n${lines.join("\n")}`, `${lines.length} 件の明細をコピーしました`);
  }

  function renderStep2() {
    if (state.workingItems.length === 0 && state.ledgerItems.length > 0) {
      syncWorkingItemsFromStep1();
    }
    const excludedCount = state.workingItems.filter((w) => w.excluded).length;
    const exCountEl = $("excluded-count");
    if (exCountEl) exCountEl.textContent = String(excludedCount);

    const showExcluded = $("toggle-show-excluded") ? $("toggle-show-excluded").checked : true;
    const tbody = $("step2-tbody");
    const visibleEntries = state.workingItems
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => showExcluded || !item.excluded);

    if (!visibleEntries.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">明細がありません。Step 1 で仕訳帳を読み込むか、手動追加してください。</td></tr>`;
      return;
    }

    let activeSeq = 0;
    tbody.innerHTML = visibleEntries
      .map(({ item, idx }) => {
        const isEx = Boolean(item.excluded);
        const myNo = isEx ? 0 : ++activeSeq;
        const noCell = isEx
          ? `<span class="badge badge-neutral">除外済</span>`
          : `<span class="drag-handle" title="ドラッグして並び替え（キーボードは Alt+↑/↓）">⋮⋮</span><strong>${myNo}</strong>`;

        const confBadge =
          item.confidence === "learned" || item.confidence === "rule"
            ? `<span class="badge badge-success" title="${esc(item.match_reason)}">学習辞書</span>`
            : `<span class="badge badge-warn">要確認</span>`;

        const cn = item.change_notes || {};
        const catNote = cn.category || item.match_reason || "";
        const payeeNote =
          cn.payee ||
          (item.location
            ? item.payee && item.payee !== item.location
              ? `位置「${item.location}」→「${item.payee}」`
              : `元(位置): ${item.location}`
            : "");
        const remarksNote =
          cn.remarks || (item.summary ? `元(摘要): ${item.summary}` : "");
        const creditNote =
          cn.receipt_type || (item.credit ? `元(贷方): ${item.credit}` : "");
        const dtDisplay = item.datetime_display || item.date || "";
        const origDt = item.source_datetime || item.source_date || "";
        const dateChanged = Boolean(origDt && dtDisplay !== origDt);
        const dateNote = dateChanged ? `元(仕訳): ${origDt}` : "";

        const payeeChanged = Boolean(item.location && item.payee && item.payee !== item.location);
        const remarksChanged = Boolean(item.summary && item.remarks !== item.summary);

        const isMod = state.modifiedIds.has(item.id);
        const isActive = !isEx && state.focusedStep2Id === item.id;
        const dis = isEx ? "disabled" : "";

        const actionButtons = isEx
          ? `<button class="btn btn-secondary btn-sm" data-restore-row="${esc(item.id)}" title="この行を精算対象に戻す">↩ 復元</button>`
          : `<button class="btn ${isMod ? "btn-primary" : "btn-ghost"} btn-sm" data-learn-row="${esc(item.id)}" title="場所・摘要 → 内容・支払先・備考・種別を学習辞書に保存">💾 学習</button>
             <button class="btn btn-secondary btn-sm" data-insert-below="${idx}" title="この行の直下に手動行を追加（Alt+Enter）">＋</button>
             <button class="btn btn-secondary btn-sm" data-copy-step2-row="${myNo}" title="この行の内容をコピー">📋</button>
             <button class="btn btn-danger btn-sm" data-exclude-row="${esc(item.id)}" title="この行を精算対象から除外する">🗑</button>`;

        // Column order: No. -> 推定状態 -> 日時 -> 備考 -> 内容 -> 支払先 -> 証票 -> 種別 -> 金額 -> 操作
        return `
          <tr data-item-id="${esc(item.id)}" data-index="${idx}" class="${isEx ? "row-excluded" : ""} ${isActive ? "row-active" : ""}">
            <td class="drag-cell">${noCell}</td>
            <td>${confBadge}</td>
            <td>
              <div class="date-cell-wrap">
                <input type="text" data-field="datetime_display" value="${esc(dtDisplay)}" placeholder="2026-10-18 08:30" ${dis} />
                <a class="btn-date-cal" data-cal-link href="${esc(buildGoogleCalendarDayUrl(item.date))}" target="_blank" rel="noopener" title="この日の Google カレンダーを開く">📅</a>
              </div>
              <div class="source-diff ${dateChanged ? "changed" : ""}" data-diff="date">${esc(dateNote)}</div>
            </td>
            <td>
              <input type="text" data-field="remarks" value="${esc(item.remarks)}" placeholder="駅名・補足" ${dis} />
              <div class="source-diff ${remarksChanged ? "changed" : ""}" data-diff="remarks">${esc(remarksNote)}</div>
              ${isEx ? "" : `<div class="cal-chips" data-cal-chips>${renderCalChipsHTML(item.date)}</div>`}
            </td>
            <td>
              <input type="text" list="category-datalist" data-field="category" value="${esc(item.category)}" placeholder="出張旅費 等" ${dis} />
              ${catNote ? `<div class="source-diff">${esc(catNote)}</div>` : ""}
            </td>
            <td>
              <input type="text" data-field="payee" value="${esc(item.payee)}" placeholder="支払先" ${dis} />
              <div class="source-diff ${payeeChanged ? "changed" : ""}" data-diff="payee">${esc(payeeNote)}</div>
            </td>
            <td>
              <select data-field="has_receipt" ${dis}>
                <option value="有" ${item.has_receipt === "有" ? "selected" : ""}>有</option>
                <option value="無" ${item.has_receipt === "無" ? "selected" : ""}>無</option>
              </select>
            </td>
            <td>
              <select data-field="receipt_type" ${dis}>
                <option value="electronic" ${item.receipt_type === "electronic" ? "selected" : ""}>電子画像</option>
                <option value="paper" ${item.receipt_type === "paper" ? "selected" : ""}>紙</option>
                <option value="none" ${item.receipt_type === "none" ? "selected" : ""}>不要</option>
              </select>
              ${creditNote ? `<div class="source-diff">${esc(creditNote)}</div>` : ""}
            </td>
            <td><input type="number" data-field="amount" value="${Number(item.amount || 0)}" style="text-align:right;" ${dis} /></td>
            <td class="action-cell">
              <div class="action-cell-inner">${actionButtons}</div>
            </td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("tr[data-item-id]").forEach((tr) => {
      const id = tr.dataset.itemId;
      const idx = Number(tr.dataset.index);
      const item = state.workingItems.find((w) => w.id === id);
      if (!item) return;

      const restoreBtn = tr.querySelector("[data-restore-row]");
      if (restoreBtn) {
        restoreBtn.onclick = () => toggleItemExcluded(id, false);
        return;
      }

      // Highlight active row on focus so cursor position is always unmistakably visible
      tr.addEventListener("focusin", () => {
        state.focusedStep2Id = id;
        tbody.querySelectorAll("tr.row-active").forEach((r) => {
          if (r !== tr) r.classList.remove("row-active");
        });
        tr.classList.add("row-active");
      });

      const excludeBtn = tr.querySelector("[data-exclude-row]");
      if (excludeBtn) {
        excludeBtn.onclick = () => toggleItemExcluded(id, true);
      }

      const insertBelowBtn = tr.querySelector("[data-insert-below]");
      if (insertBelowBtn) {
        insertBelowBtn.onclick = () => insertManualRowAt(idx + 1, item.date);
      }

      const copyRowBtn = tr.querySelector("[data-copy-step2-row]");
      if (copyRowBtn) {
        copyRowBtn.onclick = () => {
          const no = Number(copyRowBtn.dataset.copyStep2Row);
          copyTextToClipboard(formatExpenseItemLine(item, no), `No.${no} の内容をコピーしました`);
        };
      }

      // Keyboard shortcuts: Alt+↑/↓ move row, Alt+Enter insert below, Alt+Shift+Enter insert above
      tr.querySelectorAll("[data-field]").forEach((input) => {
        input.addEventListener("keydown", (e) => {
          if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            const field = input.dataset.field;
            if (field === "datetime_display") {
              const parsed = normalizeDateTimeInput(input.value, item.date);
              if (parsed) {
                item.date = parsed.date;
                item.time = parsed.time;
                item.datetime_display = parsed.datetime_display;
                item.datetime_iso = parsed.datetime_iso;
              }
            } else {
              item[field] = field === "amount" ? Number(input.value || 0) : input.value;
            }
            moveWorkingItem(idx, e.key === "ArrowUp" ? -1 : 1, `[data-field="${field}"]`);
          } else if (e.altKey && e.key === "Enter") {
            e.preventDefault();
            insertManualRowAt(e.shiftKey ? idx : idx + 1, item.date);
          }
        });
      });

      // In-place updates (NO full re-render on change!) so Tab navigation never loses focus
      tr.querySelectorAll("[data-field]").forEach((input) => {
        input.onchange = () => {
          const field = input.dataset.field;
          if (field === "datetime_display") {
            const parsed = normalizeDateTimeInput(input.value, item.date);
            if (!parsed) {
              toast(`日時の形式を確認してください（例: 2026-10-18 または １０／１８ ８：３０）`, "error");
              input.value = item.datetime_display || item.date || "";
              return;
            }
            item.date = parsed.date;
            item.time = parsed.time;
            item.datetime_display = parsed.datetime_display;
            item.datetime_iso = parsed.datetime_iso;
            input.value = parsed.datetime_display;

            const calLink = tr.querySelector("[data-cal-link]");
            if (calLink) calLink.href = buildGoogleCalendarDayUrl(item.date);
            const diffEl = tr.querySelector('[data-diff="date"]');
            if (diffEl) {
              const origDt = item.source_datetime || item.source_date || "";
              const changed = Boolean(origDt && item.datetime_display !== origDt);
              diffEl.textContent = changed ? `元(仕訳): ${origDt}` : "";
              diffEl.classList.toggle("changed", changed);
            }
            if (state.calendarEvents[item.date]) {
              updateRowCalChips(tr, item.date);
            } else if (state.config.google_calendar_ical_url && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
              loadCalendarEventsForWorkingItems(false);
            }

            state.modifiedIds.add(id);
            scheduleDraftSave();

            if ($("toggle-auto-move-date")?.checked) {
              autoMoveRowByDate(id, '[data-field="remarks"]');
              return;
            }
          } else {
            item[field] = field === "amount" ? Number(input.value || 0) : input.value;

            if (field === "receipt_type") {
              item.has_receipt = item.receipt_type === "none" ? "無" : "有";
              const hasSel = tr.querySelector('[data-field="has_receipt"]');
              if (hasSel) hasSel.value = item.has_receipt;
            } else if (field === "has_receipt" && item.has_receipt === "無") {
              item.receipt_type = "none";
              const typeSel = tr.querySelector('[data-field="receipt_type"]');
              if (typeSel) typeSel.value = "none";
            } else if (field === "payee") {
              const diffEl = tr.querySelector('[data-diff="payee"]');
              if (diffEl && item.location) {
                const changed = item.payee !== item.location;
                diffEl.textContent = changed
                  ? `位置「${item.location}」→「${item.payee}」`
                  : `元(位置): ${item.location}`;
                diffEl.classList.toggle("changed", changed);
              }
            }
          }

          state.modifiedIds.add(id);
          const learnBtn = tr.querySelector("[data-learn-row]");
          if (learnBtn) {
            learnBtn.classList.remove("btn-ghost");
            learnBtn.classList.add("btn-primary");
          }
          scheduleDraftSave();
        };
      });

      const learnBtn = tr.querySelector("[data-learn-row]");
      if (learnBtn) {
        learnBtn.onclick = () => learnSingleItem(item);
      }
      wireCalChipClicks(tr);

      // Drag-and-drop reorder via handle only
      const handle = tr.querySelector(".drag-handle");
      if (handle) {
        handle.addEventListener("mousedown", () => {
          tr.draggable = true;
        });
        handle.addEventListener("mouseup", () => {
          tr.draggable = false;
        });
      }

      tr.addEventListener("dragstart", (e) => {
        dragSrcIndex = idx;
        tr.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(idx));
      });

      tr.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (dragSrcIndex === null || dragSrcIndex === idx) return;
        const rect = tr.getBoundingClientRect();
        const after = e.clientY > rect.top + rect.height / 2;
        tr.classList.toggle("drag-over-top", !after);
        tr.classList.toggle("drag-over-bottom", after);
      });

      tr.addEventListener("dragleave", () => {
        tr.classList.remove("drag-over-top", "drag-over-bottom");
      });

      tr.addEventListener("drop", (e) => {
        e.preventDefault();
        tr.classList.remove("drag-over-top", "drag-over-bottom");
        if (dragSrcIndex === null || dragSrcIndex === idx) return;

        const rect = tr.getBoundingClientRect();
        const insertAfter = e.clientY > rect.top + rect.height / 2;
        const itemsCopy = [...state.workingItems];
        const [moved] = itemsCopy.splice(dragSrcIndex, 1);
        let targetIdx = idx;
        if (dragSrcIndex < idx) targetIdx -= 1;
        if (insertAfter) targetIdx += 1;
        itemsCopy.splice(targetIdx, 0, moved);

        reorderWorkingItems(itemsCopy);
        dragSrcIndex = null;
        renderStep2();
        scheduleDraftSave();
      });

      tr.addEventListener("dragend", () => {
        tr.draggable = false;
        tr.classList.remove("dragging", "drag-over-top", "drag-over-bottom");
        dragSrcIndex = null;
      });
    });
  }

  async function learnSingleItem(item) {
    if (!item.category || !item.payee) {
      toast("「内容」と「支払先」を入力してから学習保存してください", "error");
      return;
    }
    try {
      const res = await api("/api/rules/learn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          location: item.location || item.payee,
          summary: item.summary || item.remarks || "",
          category: item.category,
          payee: item.payee,
          remarks: item.remarks || "",
          receipt_type: item.receipt_type || "paper",
          has_receipt: item.has_receipt || "有",
          match_mode: "exact",
        }),
      });
      state.rules = res.rules;
      state.modifiedIds.delete(item.id);
      item.confidence = "learned";
      item.match_reason = "学習辞書（保存済）";
      updateDictCountPill(res.rules);
      renderStep2();
      toast(`「${item.payee} → ${item.category}」を学習辞書に保存しました`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function learnAllModified() {
    const targets = getActiveItems().filter((w) => state.modifiedIds.has(w.id));
    if (!targets.length) {
      toast("変更された行はありません");
      return;
    }
    for (const item of targets) {
      if (item.category && item.payee) {
        await learnSingleItem(item);
      }
    }
  }

  // ---------- Step 3: Receipt Linking & Cropping ----------
  function getLinkedNosMap() {
    const map = new Map(); // no -> [linkId, ...]
    state.receiptLinks.forEach((l) => {
      l.item_nos.forEach((no) => {
        if (!map.has(no)) map.set(no, []);
        map.get(no).push(l.id);
      });
    });
    return map;
  }

  function updateLinkButtonsState() {
    const canLink = Boolean(state.activeImage);
    const label = state.editingLinkId ? "💾 紐づけを更新する" : "🔗 選択中の証憑に紐づける";
    ["btn-link-image", "btn-link-image-top"].forEach((id) => {
      const btn = $(id);
      if (!btn) return;
      btn.disabled = !canLink;
      btn.textContent = label;
    });

    const banner = $("edit-link-banner");
    if (!banner) return;
    if (!state.editingLinkId) {
      banner.classList.add("hidden");
      return;
    }
    const link = state.receiptLinks.find((l) => l.id === state.editingLinkId);
    if (!link) {
      state.editingLinkId = null;
      banner.classList.add("hidden");
      return;
    }
    banner.classList.remove("hidden");
    banner.innerHTML = `
      <div><strong>✏️ 紐づけ編集中：</strong> ${esc(link.filename)} — 左のチェックを増減して「💾 紐づけを更新する」を押してください</div>
      <button type="button" id="btn-cancel-edit-link" class="btn btn-secondary btn-sm">編集キャンセル</button>
    `;
    const cancelBtn = $("btn-cancel-edit-link");
    if (cancelBtn) cancelBtn.onclick = cancelEditingLink;
  }

  function startEditingLink(link) {
    state.editingLinkId = link.id;
    state.checkedItemNos = new Set(link.item_nos);
    selectActiveImage(
      {
        id: link.image_id,
        url: link.image_url,
        filename: link.filename,
      },
      null
    );
    renderStep3Items();
    renderReceiptLinks();
    updateLinkButtonsState();
    const step3El = $("step-3");
    if (step3El) step3El.scrollIntoView({ behavior: "smooth", block: "start" });
    toast(`紐づけ編集モード：チェックを変更して「💾 紐づけを更新する」を押してください`);
  }

  function cancelEditingLink() {
    state.editingLinkId = null;
    state.checkedItemNos.clear();
    renderStep3Items();
    renderReceiptLinks();
    updateLinkButtonsState();
  }

  function renderStep3Items() {
    const tbody = $("step3-items-tbody");
    const linkedMap = getLinkedNosMap();
    const activeItems = getActiveItems();

    if (!activeItems.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">明細がありません。Step 1〜2 を完了してください。</td></tr>`;
      return;
    }

    tbody.innerHTML = activeItems
      .map((item, idx) => {
        const no = idx + 1;
        const checked = state.checkedItemNos.has(no);
        const isPaper = item.has_receipt === "有" && item.receipt_type === "paper";
        const isNone = item.has_receipt === "無" || item.receipt_type === "none";
        const links = linkedMap.get(no) || [];

        let statusBadge = `<span class="badge badge-warn">未紐づけ</span>`;
        let statusText = "未紐づけ";
        let isDone = false;
        if (isNone) {
          statusBadge = `<span class="badge badge-neutral">不要(無)</span>`;
          statusText = "不要";
          isDone = true;
        } else if (isPaper && links.length > 0) {
          statusBadge = `<span class="badge badge-danger">重複注意</span>`;
          statusText = "重複注意";
        } else if (isPaper) {
          statusBadge = `<span class="badge badge-info">紙（自動）</span>`;
          statusText = "紙";
          isDone = true;
        } else if (links.length > 1) {
          statusBadge = `<span class="badge badge-danger">重複(${links.length})</span>`;
          statusText = "重複";
        } else if (links.length === 1) {
          statusBadge = `<span class="badge badge-success">画像済</span>`;
          statusText = "画像済";
          isDone = true;
        }

        const rowClass = checked ? "row-checked" : isDone ? "row-done" : "";

        return `
          <tr class="${rowClass}">
            <td>
              <input type="checkbox" data-check-no="${no}" ${checked ? "checked" : ""} ${isPaper || isNone ? "disabled" : ""} />
            </td>
            <td><strong>${no}</strong></td>
            <td style="white-space:nowrap;font-size:12px;">${esc(item.datetime_display || item.date)}</td>
            <td>
              <div><strong>${esc(item.payee)}</strong></div>
              ${item.location ? `<div class="source-diff">場所: ${esc(item.location)}</div>` : ""}
              <div class="hint">${esc(item.remarks || item.category)}</div>
            </td>
            <td class="num">${fmtYen(item.amount)}</td>
            <td>
              <select data-step3-type="${no}">
                <option value="electronic" ${!isPaper && !isNone ? "selected" : ""}>電子画像</option>
                <option value="paper" ${isPaper ? "selected" : ""}>紙</option>
                <option value="none" ${isNone ? "selected" : ""}>証票なし</option>
              </select>
            </td>
            <td>${statusBadge}</td>
            <td><button type="button" class="btn btn-ghost btn-sm" data-copy-step3-row="${no}" data-status-text="${esc(statusText)}" title="この行の内容をコピー">📋</button></td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("[data-check-no]").forEach((cb) => {
      cb.onchange = () => {
        const no = Number(cb.dataset.checkNo);
        if (cb.checked) state.checkedItemNos.add(no);
        else state.checkedItemNos.delete(no);
        renderStep3Items();
      };
    });

    tbody.querySelectorAll("[data-copy-step3-row]").forEach((btn) => {
      btn.onclick = () => {
        const no = Number(btn.dataset.copyStep3Row);
        const item = activeItems[no - 1];
        if (!item) return;
        copyTextToClipboard(
          formatExpenseItemLine(item, no, btn.dataset.statusText || ""),
          `No.${no} の内容をコピーしました`
        );
      };
    });

    tbody.querySelectorAll("[data-step3-type]").forEach((sel) => {
      sel.onchange = () => {
        const no = Number(sel.dataset.step3Type);
        const item = getActiveItems()[no - 1];
        if (!item) return;
        item.receipt_type = sel.value;
        item.has_receipt = sel.value === "none" ? "無" : "有";
        if (sel.value !== "electronic") {
          state.checkedItemNos.delete(no);
        }
        renderStep3Items();
        renderReceiptLinks();
        scheduleDraftSave();
      };
    });

    updateCheckedItemsSummary();
    updateLinkButtonsState();
  }

  function updateCheckedItemsSummary() {
    const nos = [...state.checkedItemNos].sort((a, b) => a - b);
    $("checked-items-summary").textContent = nos.length
      ? `紐づけ対象：No. ${nos.join(", ")}（${nos.length} 件を1枚の画像にまとめます）`
      : "左の表から紐づける明細にチェックを入れてください。";
  }

  function getLinkedNosForImageIds(imageIds) {
    const idSet = new Set(imageIds.filter(Boolean));
    const nos = new Set();
    state.receiptLinks.forEach((link) => {
      if (idSet.has(link.image_id)) {
        link.item_nos.forEach((n) => nos.add(n));
      }
    });
    return [...nos].sort((a, b) => a - b);
  }

  async function refreshReceiptGalleries() {
    try {
      const res = await api("/api/receipts/list");
      state.uploadedImages = res.uploaded_images || [];
      renderGallery("upload-gallery", state.uploadedImages);

      const cloudNote = $("cloud-status-note");
      const cloudGal = $("cloud-gallery");
      if (!state.onedriveStatus?.signed_in) {
        state.cloudFolderWebUrl = "";
        cloudNote.textContent = "OneDrive にサインインすると証憑フォルダの画像・PDF が自動で読み込まれます。";
        cloudGal.innerHTML = "";
      } else if (!state.config.onedrive_screenshot_dir) {
        state.cloudFolderWebUrl = "";
        cloudNote.textContent = "「⚙️ 設定」で OneDrive 証憑フォルダを指定してください。";
        cloudGal.innerHTML = "";
      } else {
        try {
          const cres = await api("/api/onedrive/screenshots");
          state.cloudImages = cres.images || [];
          state.cloudFolderWebUrl = cres.folder_web_url || "";
          renderCloudGallery(state.cloudImages);
          preloadCloudReceipts(state.cloudImages, cres.folder);
        } catch (cerr) {
          cloudNote.textContent = cerr.message;
        }
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function preloadCloudReceipts(images, folderName) {
    const runId = ++state.preloadRunId;
    const total = images.length;
    const cloudNote = $("cloud-status-note");
    if (!total) {
      cloudNote.textContent = `OneDrive: /${folderName}（0 件）`;
      return;
    }

    // Initialize unloaded entries as loading
    images.forEach((img) => {
      if (!state.cloudImportedMap[img.remote_path]) {
        state.cloudImportedMap[img.remote_path] = { status: "loading", items: [] };
      }
    });
    renderCloudGallery(images);

    let doneCount = images.filter(
      (img) => state.cloudImportedMap[img.remote_path]?.status === "loaded"
    ).length;

    const updateProgressNote = () => {
      if (runId !== state.preloadRunId) return;
      if (doneCount >= total) {
        cloudNote.textContent = `OneDrive: /${folderName}（${total} 件すべて読込済・クリックで拡大表示）`;
      } else {
        cloudNote.textContent = `OneDrive: /${folderName}（自動読込中 ${doneCount} / ${total} 件... 完了した証憑から明るくなります）`;
      }
    };
    updateProgressNote();

    const queue = images.filter(
      (img) => state.cloudImportedMap[img.remote_path]?.status !== "loaded"
    );

    const worker = async () => {
      while (queue.length > 0 && runId === state.preloadRunId) {
        const img = queue.shift();
        if (!img) break;
        try {
          const imported = await api("/api/onedrive/screenshots/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              remote_path: img.remote_path,
              filename: img.filename,
              modified_at: img.modified_at || "",
            }),
          });
          const pages = Array.isArray(imported.items) && imported.items.length ? imported.items : [imported];
          state.cloudImportedMap[img.remote_path] = { status: "loaded", items: pages };
        } catch {
          state.cloudImportedMap[img.remote_path] = { status: "error", items: [] };
        }
        doneCount += 1;
        if (runId === state.preloadRunId) {
          updateProgressNote();
          renderCloudGallery(state.cloudImages);
        }
      }
    };

    // Concurrent queue (3 parallel requests) keeps UI snappy without overloading network
    const concurrency = Math.min(3, queue.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  function renderCloudGallery(images) {
    const el = $("cloud-gallery");
    if (!images.length) {
      el.innerHTML = `<div class="hint" style="padding:12px;">証憑フォルダに画像・PDF がありません</div>`;
      return;
    }

    const unlinkedOnly = $("toggle-unlinked-only")?.checked || false;
    const visible = images.filter((img) => {
      if (!unlinkedOnly) return true;
      const entry = state.cloudImportedMap[img.remote_path];
      const linkedNos = getLinkedNosForImageIds((entry?.items || []).map((x) => x.id));
      return linkedNos.length === 0;
    });

    if (!visible.length) {
      el.innerHTML = `<div class="hint" style="padding:12px;">未紐づけの証憑はありません 🎉</div>`;
      return;
    }

    el.innerHTML = visible
      .map((img) => {
        const entry = state.cloudImportedMap[img.remote_path];
        const status = entry?.status || "loading";
        const pages = entry?.items || [];
        const firstPage = pages[0];
        const linkedNos = getLinkedNosForImageIds(pages.map((p) => p.id));
        const isSelected = pages.some((p) => p.id === state.activeImage?.id);
        const previewSrc = firstPage?.url || img.thumbnail_url || "";

        const classes = [
          "thumb-card",
          status === "loaded" ? "thumb-loaded" : "thumb-loading",
          linkedNos.length ? "thumb-linked" : "",
          isSelected ? "selected" : "",
        ]
          .filter(Boolean)
          .join(" ");

        const topLeftBadge = linkedNos.length
          ? `<span class="mini-tag mini-tag-linked">✓ No.${linkedNos.join(",")}</span>`
          : status === "loading"
          ? `<span class="mini-tag mini-tag-loading">読込中</span>`
          : "";
        const topRightBadge = img.is_pdf ? `<span class="mini-tag mini-tag-pdf">PDF</span>` : "";

        return `
          <div class="${classes}" data-cloud-path="${esc(img.remote_path)}" data-cloud-name="${esc(img.filename)}" data-cloud-mtime="${esc(img.modified_at || "")}">
            <div class="thumb-badge-top"><span>${topLeftBadge}</span><span>${topRightBadge}</span></div>
            ${previewSrc ? `<img src="${esc(previewSrc)}" alt="${esc(img.filename)}" />` : `<div style="height:92px;display:flex;align-items:center;justify-content:center;background:#e2e8f0;font-size:24px;">${img.is_pdf ? "📄" : "🖼️"}</div>`}
            <div class="thumb-name" title="${esc(img.filename)}">${esc(img.filename)}</div>
          </div>
        `;
      })
      .join("");

    el.querySelectorAll("[data-cloud-path]").forEach((card) => {
      card.onclick = async () => {
        const remotePath = card.dataset.cloudPath;
        const fname = card.dataset.cloudName;
        const mtime = card.dataset.cloudMtime;
        const existing = state.cloudImportedMap[remotePath];
        if (existing?.status === "loaded" && existing.items.length) {
          selectActiveImage(existing.items[0], existing.items);
          return;
        }
        try {
          toast(`証憑を読み込み中: ${fname}...`);
          const imported = await api("/api/onedrive/screenshots/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ remote_path: remotePath, filename: fname, modified_at: mtime }),
          });
          const pages = Array.isArray(imported.items) && imported.items.length ? imported.items : [imported];
          state.cloudImportedMap[remotePath] = { status: "loaded", items: pages };
          renderCloudGallery(state.cloudImages);
          selectActiveImage(pages[0], pages);
        } catch (err) {
          toast(err.message, "error");
        }
      };
    });
  }

  function renderGallery(containerId, images) {
    const el = $(containerId);
    if (!images.length) {
      el.innerHTML = `<div class="hint" style="padding:12px;">アップロードされた証憑はありません</div>`;
      return;
    }

    const unlinkedOnly = $("toggle-unlinked-only")?.checked || false;
    const visible = images.filter((img) => {
      if (!unlinkedOnly) return true;
      return getLinkedNosForImageIds([img.id]).length === 0;
    });

    if (!visible.length) {
      el.innerHTML = `<div class="hint" style="padding:12px;">未紐づけの証憑はありません 🎉</div>`;
      return;
    }

    el.innerHTML = visible
      .map((img) => {
        const linkedNos = getLinkedNosForImageIds([img.id]);
        const isSelected = state.activeImage?.id === img.id;
        const classes = [
          "thumb-card thumb-loaded",
          linkedNos.length ? "thumb-linked" : "",
          isSelected ? "selected" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const linkedBadge = linkedNos.length
          ? `<span class="mini-tag mini-tag-linked">✓ No.${linkedNos.join(",")}</span>`
          : "";
        return `
          <div class="${classes}" data-select-img="${esc(img.id)}">
            <div class="thumb-badge-top"><span>${linkedBadge}</span><span></span></div>
            <img src="${esc(img.url)}" alt="${esc(img.filename)}" loading="lazy" />
            <div class="thumb-name" title="${esc(img.filename)}">${esc(img.filename)}</div>
          </div>
        `;
      })
      .join("");

    el.querySelectorAll("[data-select-img]").forEach((card) => {
      card.onclick = () => {
        const found = state.uploadedImages.find((x) => x.id === card.dataset.selectImg);
        if (found) selectActiveImage(found, [found]);
      };
    });
  }

  function applyViewerZoom() {
    const imgEl = $("active-img-preview");
    if (!imgEl) return;
    imgEl.style.width = `${state.viewerZoom}%`;
    imgEl.style.maxWidth = state.viewerZoom > 100 ? "none" : "100%";
    $("btn-zoom-reset").textContent = `${state.viewerZoom}%`;
  }

  function selectActiveImage(img, pages = null) {
    state.activeImage = img;
    if (pages && Array.isArray(pages)) {
      state.activeImagePages = pages;
    } else if (!state.activeImagePages.some((p) => p.id === img.id)) {
      state.activeImagePages = [img];
    }
    state.viewerZoom = 100;

    const preview = $("active-img-preview");
    const placeholder = $("viewer-placeholder");
    preview.src = img.url;
    preview.classList.remove("hidden");
    placeholder.classList.add("hidden");
    $("active-img-name").textContent = img.filename;
    $("btn-open-crop").disabled = false;
    $("btn-restore-original").disabled = false;
    $("btn-auto-trim").disabled = false;
    updateLinkButtonsState();
    applyViewerZoom();

    // Render multi-page PDF switcher pills if applicable
    const pillsWrap = $("pdf-page-pills");
    if (state.activeImagePages.length > 1) {
      pillsWrap.innerHTML = state.activeImagePages
        .map(
          (p, i) =>
            `<button type="button" class="btn ${p.id === img.id ? "btn-primary" : "btn-secondary"} btn-sm" data-pdf-page="${i}">p${i + 1}</button>`
        )
        .join("");
      pillsWrap.querySelectorAll("[data-pdf-page]").forEach((btn) => {
        btn.onclick = () => {
          const target = state.activeImagePages[Number(btn.dataset.pdfPage)];
          if (target) selectActiveImage(target, state.activeImagePages);
        };
      });
    } else {
      pillsWrap.innerHTML = "";
    }

    renderCloudGallery(state.cloudImages);
    renderGallery("upload-gallery", state.uploadedImages);
  }

  async function uploadFiles(fileList) {
    for (const file of fileList) {
      const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
      if (!file.type.startsWith("image/") && !isPdf) continue;
      const fd = new FormData();
      fd.append("file", file);
      try {
        const uploaded = await api("/api/receipts/upload", { method: "POST", body: fd });
        const pages = Array.isArray(uploaded.items) && uploaded.items.length ? uploaded.items : [uploaded];
        await refreshReceiptGalleries();
        selectActiveImage(pages[0], pages);
        toast(`証憑を取り込みました: ${file.name}${pages.length > 1 ? `（${pages.length} ページ）` : ""}`, "success");
      } catch (err) {
        toast(err.message, "error");
      }
    }
  }

  function syncUpdatedReceiptUrl(imageId, newUrl) {
    // Update activeImage, activeImagePages, cloudImportedMap, uploadedImages, and receiptLinks in-place
    if (state.activeImage && state.activeImage.id === imageId) {
      state.activeImage.url = newUrl;
      $("active-img-preview").src = newUrl;
    }
    state.activeImagePages.forEach((p) => {
      if (p.id === imageId) p.url = newUrl;
    });
    Object.values(state.cloudImportedMap).forEach((entry) => {
      (entry.items || []).forEach((it) => {
        if (it.id === imageId) it.url = newUrl;
      });
    });
    state.uploadedImages.forEach((it) => {
      if (it.id === imageId) it.url = newUrl;
    });
    state.receiptLinks.forEach((l) => {
      if (l.image_id === imageId) l.image_url = newUrl;
    });
    renderCloudGallery(state.cloudImages);
    renderGallery("upload-gallery", state.uploadedImages);
    renderReceiptLinks();
    scheduleDraftSave();
  }

  async function restoreOriginalActiveImage() {
    if (!state.activeImage) return;
    try {
      const res = await api("/api/receipts/restore-original", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_id: state.activeImage.id }),
      });
      syncUpdatedReceiptUrl(state.activeImage.id, res.url);
      toast("証憑をトリミング前の全体画像に戻しました", "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function reAutoTrimActiveImage() {
    if (!state.activeImage) return;
    try {
      const res = await api("/api/receipts/auto-trim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image_id: state.activeImage.id, tolerance: 20 }),
      });
      syncUpdatedReceiptUrl(state.activeImage.id, res.url);
      toast(
        res.auto_trimmed
          ? "上下左右の余白を自動トリミングしました"
          : "余白が検出されませんでした（全体画像そのままです）",
        "success"
      );
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function linkActiveImage() {
    if (!state.activeImage) {
      toast("紐づける証憑を選択してください", "error");
      return;
    }
    const nos = [...state.checkedItemNos].sort((a, b) => a - b);
    if (!nos.length) {
      toast("左の明細表から紐づける行にチェックを入れてください", "error");
      return;
    }

    if (state.editingLinkId) {
      const target = state.receiptLinks.find((l) => l.id === state.editingLinkId);
      if (target) {
        target.image_id = state.activeImage.id;
        target.image_url = state.activeImage.url;
        target.filename = state.activeImage.filename;
        target.item_nos = nos;
      }
      state.editingLinkId = null;
      state.checkedItemNos.clear();
      renderStep3Items();
      renderReceiptLinks();
      renderCloudGallery(state.cloudImages);
      renderGallery("upload-gallery", state.uploadedImages);
      updateLinkButtonsState();
      scheduleDraftSave();
      toast(`紐づけを No. ${nos.join(", ")} に更新しました`, "success");
      return;
    }

    state.receiptLinks.push({
      id: `link_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      image_id: state.activeImage.id,
      image_url: state.activeImage.url,
      filename: state.activeImage.filename,
      item_nos: nos,
    });
    state.checkedItemNos.clear();
    renderStep3Items();
    renderReceiptLinks();
    renderCloudGallery(state.cloudImages);
    renderGallery("upload-gallery", state.uploadedImages);
    updateLinkButtonsState();
    scheduleDraftSave();
    toast(`No. ${nos.join(", ")} に証憑を紐づけました`, "success");
  }

  function renderReceiptLinks() {
    const paperNos = getActiveItems()
      .map((i, idx) => (i.has_receipt === "有" && i.receipt_type === "paper" ? idx + 1 : null))
      .filter(Boolean);
    const paperCount = paperNos.length;
    $("sheet2-summary-badge").textContent = `証憑ID順（電子 E-01〜 ${state.receiptLinks.length} 枚 / 紙 P-01〜 ${paperCount} 件）`;

    const container = $("receipt-links-list");
    if (!state.receiptLinks.length && paperCount === 0) {
      container.innerHTML = `<div class="hint">まだ Sheet2 登録項目がありません。</div>`;
      return;
    }

    const sortedLinks = [...state.receiptLinks].sort(
      (a, b) => Math.min(...a.item_nos) - Math.min(...b.item_nos)
    );

    const cards = sortedLinks.map((link, idx) => {
      const rid = `E-${String(idx + 1).padStart(2, "0")}`;
      const nos = [...link.item_nos].sort((a, b) => a - b);
      const isEditing = state.editingLinkId === link.id;
      const refNote =
        nos.length > 1
          ? `No.${nos[0]} に証憑添付、No.${nos.slice(1).join(", ")} は「${rid}参照」行として 1行1明細 で出力`
          : `No.${nos[0]} に証憑添付（1行1明細）`;
      return `
      <div class="link-card clickable ${isEditing ? "editing" : ""}" data-edit-link="${esc(link.id)}" title="クリックして紐づけ明細を再編集">
        <img src="${esc(link.image_url)}" alt="${esc(link.filename)}" />
        <div class="link-card-body">
          <div class="no-pills">
            <span class="badge badge-success">${rid}</span>
            ${nos.map((n) => `<span class="badge badge-info">No.${n}</span>`).join("")}
          </div>
          <div class="thumb-name" title="${esc(link.filename)}">${esc(link.filename)}</div>
          <div class="source-diff">${esc(refNote)}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:4px;">
          <button type="button" class="btn btn-secondary btn-sm" data-edit-link-btn="${esc(link.id)}">✏️ 編集</button>
          <button type="button" class="btn btn-danger btn-sm" data-remove-link="${esc(link.id)}">解除</button>
        </div>
      </div>
    `;
    });

    if (paperCount > 0) {
      cards.push(`
        <div class="link-card">
          <div style="font-size:28px;width:60px;text-align:center;">🧾</div>
          <div class="link-card-body">
            <div class="no-pills">
              <span class="badge badge-neutral">P-01〜P-${String(paperCount).padStart(2, "0")}</span>
              ${paperNos.map((n) => `<span class="badge badge-neutral">No.${n}</span>`).join("")}
            </div>
            <div class="hint">明細番号順（Step 3 の順）に「紙」（貼付用の広い枠）で出力されます</div>
          </div>
        </div>
      `);
    }

    container.innerHTML = cards.join("");
    container.querySelectorAll("[data-edit-link]").forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest("[data-remove-link]")) return;
        const link = state.receiptLinks.find((l) => l.id === card.dataset.editLink);
        if (link) startEditingLink(link);
      };
    });
    container.querySelectorAll("[data-remove-link]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        if (state.editingLinkId === btn.dataset.removeLink) {
          state.editingLinkId = null;
          state.checkedItemNos.clear();
        }
        state.receiptLinks = state.receiptLinks.filter((l) => l.id !== btn.dataset.removeLink);
        renderStep3Items();
        renderReceiptLinks();
        renderCloudGallery(state.cloudImages);
        renderGallery("upload-gallery", state.uploadedImages);
        updateLinkButtonsState();
        scheduleDraftSave();
      };
    });
  }

  // ---------- Image Cropper Modal ----------
  const cropState = { img: null, dragging: false, startX: 0, startY: 0, curX: 0, curY: 0, rect: null };

  function openCropModal() {
    if (!state.activeImage) return;
    $("crop-modal").classList.remove("hidden");
    const canvas = $("crop-canvas");
    const ctx = canvas.getContext("2d");
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const maxW = 760;
      const maxH = 480;
      const scale = Math.min(maxW / img.width, maxH / img.height, 1);
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      cropState.img = img;
      cropState.rect = null;
      drawCropCanvas(ctx, canvas);
    };
    img.src = state.activeImage.url;
  }

  function drawCropCanvas(ctx, canvas) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!cropState.img) return;
    ctx.drawImage(cropState.img, 0, 0, canvas.width, canvas.height);
    if (cropState.rect) {
      const { x, y, w, h } = cropState.rect;
      ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      ctx.drawImage(cropState.img, 0, 0, canvas.width, canvas.height);
      ctx.restore();
      ctx.strokeStyle = "#3b82f6";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, w, h);
    }
  }

  function setupCropCanvasEvents() {
    const canvas = $("crop-canvas");
    const ctx = canvas.getContext("2d");
    const getPos = (e) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: ((e.clientX - r.left) * canvas.width) / r.width,
        y: ((e.clientY - r.top) * canvas.height) / r.height,
      };
    };
    canvas.addEventListener("mousedown", (e) => {
      const p = getPos(e);
      cropState.dragging = true;
      cropState.startX = p.x;
      cropState.startY = p.y;
      cropState.rect = { x: p.x, y: p.y, w: 0, h: 0 };
    });
    canvas.addEventListener("mousemove", (e) => {
      if (!cropState.dragging) return;
      const p = getPos(e);
      cropState.rect = {
        x: Math.min(cropState.startX, p.x),
        y: Math.min(cropState.startY, p.y),
        w: Math.abs(p.x - cropState.startX),
        h: Math.abs(p.y - cropState.startY),
      };
      drawCropCanvas(ctx, canvas);
    });
    window.addEventListener("mouseup", () => {
      cropState.dragging = false;
    });

    $("btn-crop-reset").onclick = () => {
      cropState.rect = null;
      drawCropCanvas(ctx, canvas);
    };

    $("btn-crop-apply").onclick = async () => {
      if (!state.activeImage || !cropState.rect || cropState.rect.w < 10 || cropState.rect.h < 10) {
        toast("切り抜く範囲をドラッグして選択してください", "error");
        return;
      }
      try {
        const res = await api("/api/receipts/crop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            image_id: state.activeImage.id,
            crop_x: cropState.rect.x / canvas.width,
            crop_y: cropState.rect.y / canvas.height,
            crop_w: cropState.rect.w / canvas.width,
            crop_h: cropState.rect.h / canvas.height,
            normalized: true,
          }),
        });
        $("crop-modal").classList.add("hidden");
        await refreshReceiptGalleries();
        // Switch to upload tab where cropped copy lives
        document.querySelector('[data-img-tab="upload"]').click();
        selectActiveImage(res);
        toast("切り抜きコピーを作成しました（元画像はそのままです）", "success");
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  // ---------- Step 4: Validation ----------
  async function runValidation() {
    try {
      const res = await api("/api/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: getActiveItems(),
          receipt_links: state.receiptLinks,
        }),
      });
      state.lastValidation = res;

      const banner = $("validation-banner");
      banner.className = `validation-banner ${res.ok ? "ok" : "ng"}`;
      banner.textContent = res.ok
        ? `✅ 自動チェック合格！（明細 ${res.item_count} 件 / 合計 ${fmtYen(res.grand_total)} / Sheet1↔Sheet2 整合OK）`
        : `⚠️ 要修正のエラーが ${res.errors.length} 件あります。下の内容を確認して修正してください。`;

      $("validation-errors").innerHTML = res.errors.length
        ? res.errors
            .map(
              (e) => `
            <div class="check-item error">
              <strong>${esc(e.title)}</strong>
              <div>${esc(e.detail)}</div>
            </div>
          `
            )
            .join("")
        : `<div class="check-item ok">エラーはありません。</div>`;

      $("validation-warnings").innerHTML = res.warnings.length
        ? res.warnings
            .map(
              (w) => `
            <div class="check-item warn">
              <strong>${esc(w.title)}</strong>
              <div>${esc(w.detail)}</div>
            </div>
          `
            )
            .join("")
        : `<div class="check-item ok">警告はありません。</div>`;

      $("summary-cat-tbody").innerHTML = (res.category_summary || [])
        .map(
          (c) => `
          <tr>
            <td>${esc(c.category)}</td>
            <td class="num">${c.count} 件</td>
            <td class="num">${fmtYen(c.amount)}</td>
          </tr>
        `
        )
        .join("");
      $("summary-total-count").textContent = `${res.item_count} 件`;
      $("summary-total-amount").textContent = fmtYen(res.grand_total);

      $("paper-addressee-reminder").innerHTML = `
        <div>紙の領収書の宛名は <strong>「${esc(res.receipt_addressee)}」</strong> になっているか確認してください（${res.paper_receipt_count} 件）。</div>
      `;
      $("paper-items-list").innerHTML = res.paper_items.length
        ? res.paper_items
            .map(
              (p) => `
            <div class="paper-row">
              <span><strong>No.${p.no}</strong> ${esc(p.date)} — ${esc(p.payee)}</span>
              <strong>${fmtYen(p.amount)}</strong>
            </div>
          `
            )
            .join("")
        : `<div class="hint">紙の領収書はありません。</div>`;
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ---------- Step 5: Export ----------
  function renderStep5Summary() {
    updateFilenamePreview();
    const active = getActiveItems();
    const total = active.reduce((acc, i) => acc + Number(i.amount || 0), 0);
    const creator = ($("meta-creator").value || "川端").trim();
    const applicant = ($("meta-applicant").value || "冯熙").trim();
    const dept = ($("meta-department").value || "天山アルテック大阪事務所").trim();
    const appDate = $("meta-app-date").value || todayISO();

    $("export-summary-box").innerHTML = `
      <div><span class="hint">出力ファイル名</span><div><strong>${esc($("filename-preview").textContent)}</strong></div></div>
      <div><span class="hint">ファイル作成者</span><div><strong>${esc(creator)}</strong></div></div>
      <div><span class="hint">シート内申請者 ([ 氏 名 ])</span><div><strong>${esc(applicant)}</strong></div></div>
      <div><span class="hint">所属 / 申請日</span><div><strong>${esc(dept)}</strong> / ${esc(appDate)}</div></div>
      <div><span class="hint">明細件数 / 合計</span><div><strong>${active.length} 件 / ${fmtYen(total)}</strong></div></div>
    `;
  }

  async function exportExcel() {
    const active = getActiveItems();
    if (!active.length) {
      toast("出力する明細が 0 件です", "error");
      return;
    }
    const btn = $("btn-export-excel");
    btn.disabled = true;
    btn.textContent = "Excel を生成中...";
    try {
      const res = await api("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: active,
          receipt_links: state.receiptLinks,
          creator_name: $("meta-creator").value.trim(),
          applicant_name: $("meta-applicant").value.trim(),
          department: $("meta-department").value.trim(),
          application_date: $("meta-app-date").value,
          creation_date: $("export-creation-date").value,
          upload_to_onedrive: $("export-upload-onedrive").checked,
          onedrive_output_dir: $("export-od-dir").value.trim(),
        }),
      });

      const box = $("export-result-box");
      box.classList.remove("hidden");
      const odInfo = res.onedrive_upload
        ? `<p><strong>☁️ OneDrive 保存先：</strong> <code>/${esc(res.onedrive_upload.path)}</code> ${res.onedrive_upload.web_url ? `<a href="${esc(res.onedrive_upload.web_url)}" target="_blank" rel="noopener">OneDrive で開く ↗</a>` : ""}</p>`
        : `<p class="hint">※OneDrive 未サインインのため一時ファイルのみ生成しました。下のボタンからダウンロードできます。</p>`;
      box.innerHTML = `
        <h3 style="margin-top:0;color:#16a34a;">✅ 経費精算書 Excel を出力しました！</h3>
        ${odInfo}
        <p class="hint">使用書式：${esc(res.used_template)} / 明細 ${res.item_count} 件 / 合計 ${fmtYen(res.grand_total)}
          ${res.renamed_to_avoid_overwrite ? "（同名ファイルが存在したため上書き防止で連番を付与しました）" : ""}
        </p>
        <a class="btn btn-primary btn-sm" href="/api/export/download?path=${encodeURIComponent(res.output_path)}">⬇️ ブラウザでダウンロード</a>
      `;
      toast(`出力完了: ${res.filename}`, "success");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "📄 経費精算書 Excel を生成する";
    }
  }

  // ---------- Modals: Settings & Rules ----------
  async function openSettingsModal() {
    try {
      const meta = await api("/api/meta");
      state.config = meta.config;
      state.onedriveStatus = meta.onedrive_status || state.onedriveStatus;
      const c = meta.config;
      $("cfg-od-client-id").value = c.onedrive_client_id || "";
      $("cfg-od-tenant-id").value = c.onedrive_tenant_id || "common";
      $("cfg-od-ledger-path").value = c.onedrive_ledger_path || "";
      $("cfg-ledger-sheet").value = c.ledger_sheet || "记账_日元";
      $("cfg-debit-filter").value = c.default_debit_filter || "应收账款 天山アルテック";
      $("cfg-od-reports-dir").value = c.onedrive_reports_dir || "";
      $("cfg-od-screenshot-dir").value = c.onedrive_screenshot_dir || "";
      $("cfg-od-output-dir").value = c.onedrive_output_dir || "";
      $("cfg-gcal-ical-url").value = c.google_calendar_ical_url || "";
      $("cfg-creator-name").value = c.creator_name || "川端";
      $("cfg-applicant-name").value = c.applicant_name || "冯熙";
      $("cfg-department").value = c.department || "天山アルテック大阪事務所";
      $("cfg-addressee").value = c.receipt_addressee || "天山アルテック株式会社";
      $("cfg-web-excel-url").value = c.web_excel_url || "";
      $("cfg-gcal-url").value = c.google_calendar_url || "https://calendar.google.com/calendar/u/0/r";
      renderOneDriveAuthUI();

      $("settings-modal").classList.remove("hidden");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function saveSettings() {
    try {
      const res = await api("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          onedrive_client_id: $("cfg-od-client-id").value.trim(),
          onedrive_tenant_id: $("cfg-od-tenant-id").value.trim() || "common",
          onedrive_ledger_path: $("cfg-od-ledger-path").value.trim(),
          ledger_sheet: $("cfg-ledger-sheet").value.trim(),
          default_debit_filter: $("cfg-debit-filter").value.trim(),
          onedrive_reports_dir: $("cfg-od-reports-dir").value.trim(),
          onedrive_screenshot_dir: $("cfg-od-screenshot-dir").value.trim(),
          onedrive_output_dir: $("cfg-od-output-dir").value.trim(),
          creator_name: $("cfg-creator-name").value.trim(),
          applicant_name: $("cfg-applicant-name").value.trim(),
          department: $("cfg-department").value.trim(),
          receipt_addressee: $("cfg-addressee").value.trim(),
          web_excel_url: $("cfg-web-excel-url").value.trim(),
          google_calendar_url: $("cfg-gcal-url").value.trim(),
          google_calendar_ical_url: $("cfg-gcal-ical-url").value.trim(),
        }),
      });
      state.config = res.config;
      state.onedriveStatus = res.onedrive_status || state.onedriveStatus;
      applyConfigToUI(res.config);
      renderOneDriveAuthUI();
      updateFilenamePreview();
      $("settings-modal").classList.add("hidden");
      toast("設定をローカル config.json に保存しました", "success");
      if (state.currentStep === 2 && res.config.google_calendar_ical_url) {
        loadCalendarEventsForWorkingItems(true);
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function openRulesModal() {
    try {
      const rules = await api("/api/rules");
      state.rules = rules;
      const list = rules.learned_rules || [];
      const kwList = rules.keyword_rules || [];
      updateDictCountPill(rules);

      const tbody = $("rules-tbody");
      tbody.innerHTML = list.length
        ? list
            .map(
              (r) => `
            <tr>
              <td>${esc(r.location)}</td>
              <td>${esc(r.summary)}</td>
              <td><strong>${esc(r.category)}</strong></td>
              <td>${esc(r.payee)}</td>
              <td>${esc(r.remarks)}</td>
              <td>${r.receipt_type === "electronic" ? "電子" : r.receipt_type === "paper" ? "紙" : "無"}</td>
              <td><button class="btn btn-danger btn-sm" data-del-rule="${esc(r.id)}">削除</button></td>
            </tr>
          `
            )
            .join("")
        : `<tr><td colspan="7" class="empty-cell">まだ個別学習パターンはありません。Step 2 の「💾 学習」で登録できます。</td></tr>`;

      tbody.querySelectorAll("[data-del-rule]").forEach((btn) => {
        btn.onclick = async () => {
          const res = await api(`/api/rules/learned/${btn.dataset.delRule}`, { method: "DELETE" });
          state.rules = res.rules;
          openRulesModal();
          toast("学習パターンを削除しました");
        };
      });

      const kwTbody = $("kw-rules-tbody");
      kwTbody.innerHTML = kwList.length
        ? kwList
            .map(
              (kr) => `
            <tr>
              <td><span class="badge ${kr.origin === "初期" ? "badge-neutral" : "badge-success"}">${esc(kr.origin || "初期")}</span></td>
              <td><strong>${esc(kr.category)}</strong></td>
              <td>${esc((kr.keywords || []).join("、"))}</td>
              <td><button class="btn btn-danger btn-sm" data-del-kw="${esc(kr.id)}">削除</button></td>
            </tr>
          `
            )
            .join("")
        : `<tr><td colspan="4" class="empty-cell">キーワード辞書は空です。</td></tr>`;

      kwTbody.querySelectorAll("[data-del-kw]").forEach((btn) => {
        btn.onclick = async () => {
          const res = await api(`/api/rules/keyword/${btn.dataset.delKw}`, { method: "DELETE" });
          state.rules = res.rules;
          openRulesModal();
          toast("キーワード辞書から削除しました");
        };
      });

      $("rules-modal").classList.remove("hidden");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // ---------- Event Wiring ----------
  document.addEventListener("DOMContentLoaded", () => {
    init();
    setupCropCanvasEvents();

    // Stepper & navigation buttons
    document.querySelectorAll(".step-tab").forEach((el) => {
      el.onclick = () => goToStep(Number(el.dataset.step));
    });
    document.querySelectorAll("[data-goto]").forEach((el) => {
      el.onclick = () => goToStep(Number(el.dataset.goto));
    });

    // Meta live preview
    $("meta-creator").oninput = updateFilenamePreview;
    $("export-creation-date").onchange = updateFilenamePreview;

    // Step 1
    document.querySelectorAll("[data-ledger-tab]").forEach((btn) => {
      btn.onclick = () => switchLedgerTab(btn.dataset.ledgerTab);
    });
    $("btn-check-prev").onclick = () => checkPreviousReports(false);
    $("btn-load-ledger-od").onclick = () => loadLedger();
    $("btn-browse-od-ledger").onclick = () => openOneDriveBrowser("od-ledger-path", "file");

    const ldz = $("ledger-dropzone");
    const lfi = $("ledger-file-input");
    ldz.onclick = () => lfi.click();
    lfi.onchange = () => {
      if (lfi.files?.[0]) uploadLedgerFile(lfi.files[0]);
      lfi.value = "";
    };
    ldz.addEventListener("dragover", (e) => {
      e.preventDefault();
      ldz.classList.add("dragover");
    });
    ldz.addEventListener("dragleave", () => ldz.classList.remove("dragover"));
    ldz.addEventListener("drop", (e) => {
      e.preventDefault();
      ldz.classList.remove("dragover");
      if (e.dataTransfer?.files?.[0]) uploadLedgerFile(e.dataTransfer.files[0]);
    });

    // OneDrive Browser Modal
    $("btn-od-up").onclick = () => loadOneDriveFolder(state.odBrowserState.parentPath);
    $("btn-od-select-folder").onclick = () => {
      const input = $(state.odBrowserState.targetInputId);
      if (input) input.value = state.odBrowserState.currentPath;
      $("od-browser-modal").classList.add("hidden");
      toast(`フォルダを選択しました: /${state.odBrowserState.currentPath}`, "success");
    };
    document.querySelectorAll("[data-od-pick]").forEach((btn) => {
      btn.onclick = () => openOneDriveBrowser(btn.dataset.odPick, btn.dataset.pickType || "file");
    });

    $("btn-select-all").onclick = () => {
      state.ledgerItems.forEach((i) => (i.selected = true));
      renderStep1Table();
    };
    $("btn-deselect-flagged").onclick = () => {
      state.ledgerItems.forEach((i) => {
        if (
          i.flags.includes("zero_amount") ||
          i.flags.includes("internal_transfer") ||
          i.flags.includes("refund_pair")
        ) {
          i.selected = false;
        }
      });
      renderStep1Table();
      toast("0円・月末戻し・取消ペアを対象外にしました");
    };

    // Step 2
    $("toggle-show-excluded").onchange = () => renderStep2();
    $("btn-refresh-ical").onclick = () => loadCalendarEventsForWorkingItems(true);
    $("btn-add-kw-rule").onclick = async () => {
      const kws = $("new-kw-text")
        .value.split(/[,、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const cat = $("new-kw-category").value.trim();
      if (!kws.length || !cat) {
        toast("キーワードと内容（科目）を入力してください", "error");
        return;
      }
      const res = await api("/api/rules/keyword", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keywords: kws, category: cat }),
      });
      state.rules = res.rules;
      $("new-kw-text").value = "";
      $("new-kw-category").value = "";
      openRulesModal();
      toast(`キーワード辞書に「${cat}」を追加しました`, "success");
    };
    $("btn-sort-step2-date").onclick = () => {
      const sorted = [...state.workingItems].sort((a, b) =>
        (a.datetime_display || a.date || "").localeCompare(b.datetime_display || b.date || "")
      );
      reorderWorkingItems(sorted);
      renderStep2();
      scheduleDraftSave();
      toast("日時昇順に並び替えました（同日内の順序は維持されています）", "success");
    };
    $("btn-copy-step2-all").onclick = () => copyExpenseTableForAI(false);
    $("btn-learn-all-modified").onclick = learnAllModified;
    $("btn-add-manual-row").onclick = () => {
      if (state.focusedStep2Id) {
        const idx = state.workingItems.findIndex((w) => w.id === state.focusedStep2Id);
        if (idx >= 0) {
          insertManualRowAt(idx + 1, state.workingItems[idx].date);
          return;
        }
      }
      insertManualRowAt(state.workingItems.length, todayISO());
    };

    // Step 3
    $("btn-save-draft").onclick = () => saveDraftNow(false);
    $("btn-reset-draft").onclick = resetDraftSession;
    $("btn-link-image-top").onclick = linkActiveImage;
    $("btn-copy-step3-all").onclick = () => copyExpenseTableForAI(false);
    $("btn-copy-step3-unlinked").onclick = () => copyExpenseTableForAI(true);
    $("btn-open-od-receipt-folder").onclick = () => {
      if (state.cloudFolderWebUrl) {
        window.open(state.cloudFolderWebUrl, "_blank", "noopener");
      } else {
        toast("OneDrive にサインインし、「⚙️ 設定」で証憑フォルダを指定してから再読込してください");
      }
    };
    $("toggle-unlinked-only").onchange = () => {
      renderCloudGallery(state.cloudImages);
      renderGallery("upload-gallery", state.uploadedImages);
    };
    $("btn-zoom-in").onclick = () => {
      state.viewerZoom = Math.min(250, state.viewerZoom + 25);
      applyViewerZoom();
    };
    $("btn-zoom-out").onclick = () => {
      state.viewerZoom = Math.max(50, state.viewerZoom - 25);
      applyViewerZoom();
    };
    $("btn-zoom-reset").onclick = () => {
      state.viewerZoom = 100;
      applyViewerZoom();
    };
    $("btn-refresh-images").onclick = () => {
      state.cloudImportedMap = {};
      refreshReceiptGalleries();
    };
    $("btn-clear-item-selection").onclick = () => {
      state.checkedItemNos.clear();
      renderStep3Items();
    };
    $("btn-link-image").onclick = linkActiveImage;
    $("btn-open-crop").onclick = openCropModal;
    $("btn-restore-original").onclick = restoreOriginalActiveImage;
    $("btn-auto-trim").onclick = reAutoTrimActiveImage;

    document.querySelectorAll("[data-img-tab]").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll("[data-img-tab]").forEach((b) => b.classList.remove("active"));
        ["cloud", "upload"].forEach((t) => {
          const el = $(`tab-${t}`);
          if (el) el.classList.toggle("active", t === btn.dataset.imgTab);
        });
        btn.classList.add("active");
      };
    });

    const dz = $("dropzone");
    const fi = $("file-input");
    dz.onclick = () => fi.click();
    fi.onchange = () => {
      if (fi.files?.length) uploadFiles(fi.files);
      fi.value = "";
    };
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
    });

    // Clipboard paste (Ctrl+V) in Step 3
    window.addEventListener("paste", async (e) => {
      if (state.currentStep !== 3) return;
      const items = e.clipboardData?.items || [];
      for (const it of items) {
        if (it.type.startsWith("image/")) {
          const blob = it.getAsFile();
          if (blob) {
            const reader = new FileReader();
            reader.onload = async () => {
              try {
                const res = await api("/api/receipts/paste", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ data_url: reader.result, filename: "clipboard.png" }),
                });
                await refreshReceiptGalleries();
                document.querySelector('[data-img-tab="upload"]').click();
                selectActiveImage(res);
                toast("クリップボードから画像を貼り付けました", "success");
              } catch (err) {
                toast(err.message, "error");
              }
            };
            reader.readAsDataURL(blob);
          }
        }
      }
    });

    // Step 4 & 5
    $("btn-rerun-validate").onclick = runValidation;
    $("btn-export-excel").onclick = exportExcel;

    // Modals & Quick Links
    $("btn-open-web-excel").onclick = () => {
      const url = (state.config.web_excel_url || "").trim();
      if (!url) {
        toast("Web Excel 仕訳帳の URL が未設定です。「⚙️ OneDrive・基本設定」から登録してください");
        openSettingsModal();
        return;
      }
      window.open(url, "_blank", "noopener");
    };
    $("btn-open-gcal").onclick = () => {
      const url = (state.config.google_calendar_url || "https://calendar.google.com/calendar/u/0/r").trim();
      window.open(url, "_blank", "noopener");
    };
    $("btn-open-settings").onclick = openSettingsModal;
    $("btn-save-settings").onclick = saveSettings;
    $("btn-open-rules").onclick = openRulesModal;
    document.querySelectorAll("[data-close-modal]").forEach((el) => {
      el.onclick = () => $(el.dataset.closeModal).classList.add("hidden");
    });
  });
})();
