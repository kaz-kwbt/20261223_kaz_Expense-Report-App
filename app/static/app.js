(() => {
  const state = {
    version: "0.1.0",
    config: {},
    pathStatus: {},
    rules: { categories: [], learned_rules: [] },
    currentStep: 1,
    ledgerItems: [],        // All extracted rows from Step 1
    workingItems: [],       // Selected rows (numbered 1..N) edited in Step 2-5
    modifiedIds: new Set(), // Track edited rows in Step 2 for batch learning
    folderImages: [],
    uploadedImages: [],
    activeImage: null,
    checkedItemNos: new Set(),
    receiptLinks: [],       // [{ id, image_id, image_url, filename, item_nos: [5, 7] }]
    lastValidation: null,
    latestTemplatePath: "",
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
    div.textContent = msg;
    $("toast-area").appendChild(div);
    setTimeout(() => div.remove(), 3500);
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
  function goToStep(step) {
    if (step >= 2 && state.workingItems.length === 0 && state.ledgerItems.some((i) => i.selected)) {
      syncWorkingItemsFromStep1();
    }
    state.currentStep = step;
    document.querySelectorAll(".step-tab").forEach((el) => {
      el.classList.toggle("active", Number(el.dataset.step) === step);
    });
    document.querySelectorAll(".step-panel").forEach((el) => {
      el.classList.toggle("active", el.id === `step-${step}`);
    });

    if (step === 2) renderStep2();
    if (step === 3) {
      renderStep3Items();
      renderReceiptLinks();
      refreshReceiptGalleries();
    }
    if (step === 4) runValidation();
    if (step === 5) renderStep5Summary();
  }

  function syncWorkingItemsFromStep1() {
    const existingById = new Map(state.workingItems.map((w) => [w.id, w]));
    const selected = state.ledgerItems.filter((i) => i.selected);
    const merged = selected.map((item) => {
      const prev = existingById.get(item.id);
      if (prev) return { ...prev, amount: item.amount };
      return { ...item, source_date: item.date };
    });
    // Preserve any manually added rows
    const manual = state.workingItems.filter((w) => w.is_manual);
    state.workingItems = [...merged, ...manual];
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
    // Remap receiptLinks & checkedItemNos so Step 3 links follow rows seamlessly
    const oldNoById = new Map(state.workingItems.map((it, idx) => [it.id, idx + 1]));
    const newNoById = new Map(newOrderItems.map((it, idx) => [it.id, idx + 1]));
    const oldToNew = new Map();
    oldNoById.forEach((oldNo, id) => {
      const newNo = newNoById.get(id);
      if (newNo) oldToNew.set(oldNo, newNo);
    });

    state.workingItems = newOrderItems;
    state.receiptLinks = state.receiptLinks.map((link) => ({
      ...link,
      item_nos: link.item_nos
        .map((n) => oldToNew.get(n))
        .filter(Boolean)
        .sort((a, b) => a - b),
    }));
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
      state.pathStatus = meta.path_status;
      state.rules = rules;

      $("version-badge").textContent = `v${state.version}`;
      $("learned-count-pill").textContent = String((rules.learned_rules || []).length);

      applyConfigToUI(meta.config);
      renderCategoryHelpers();
      updateFilenamePreview();

      if (meta.config.reports_dir) {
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
    $("ledger-path").value = cfg.ledger_path || "";
    $("ledger-sheet").value = cfg.ledger_sheet || "记账_日元";
    $("ledger-debit").value = cfg.default_debit_filter || "应收账款 天山アルテック";
    $("export-output-dir").value = cfg.output_dir || cfg.reports_dir || "";
    $("export-template-path").value = cfg.template_path || "";
    $("checklist-addressee").textContent = cfg.receipt_addressee || "天山アルテック株式会社";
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
      const res = await api("/api/reports/previous");
      const banner = $("prev-report-banner");
      if (!res.found) {
        banner.classList.add("hidden");
        if (!silent) toast("過去の精算書フォルダが未設定か、対象ファイルが見つかりませんでした");
        return;
      }
      state.latestTemplatePath = res.latest_report_path;
      if (!$("export-template-path").value) {
        $("export-template-path").value = res.latest_report_path;
      }
      banner.classList.remove("hidden");
      banner.innerHTML = `
        <div>
          <strong>前回精算書を検出：</strong> ${esc(res.latest_report_name)}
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

  async function loadLedger() {
    const ledgerPath = $("ledger-path").value.trim();
    const sheetName = $("ledger-sheet").value.trim() || "记账_日元";
    const debitFilter = $("ledger-debit").value.trim();
    const startDate = $("filter-start").value || null;
    const endDate = $("filter-end").value || null;

    if (!ledgerPath) {
      toast("仕訳帳 Excel のパスを入力してください", "error");
      return;
    }

    $("btn-load-ledger").disabled = true;
    $("btn-load-ledger").textContent = "読み込み中...";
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

      state.ledgerItems = data.items || [];
      state.workingItems = [];
      state.modifiedIds.clear();
      state.receiptLinks = [];
      state.checkedItemNos.clear();

      // Update debit datalist
      const dl = $("debit-options");
      dl.innerHTML = "";
      (data.debit_options || []).forEach((optVal) => {
        const opt = document.createElement("option");
        opt.value = optVal;
        dl.appendChild(opt);
      });

      renderStep1Table();
      toast(`${data.total_extracted} 件を昇順で読み込みました（元ファイル未変更）`, "success");
    } catch (err) {
      toast(err.message, "error");
    } finally {
      $("btn-load-ledger").disabled = false;
      $("btn-load-ledger").textContent = "📥 仕訳帳を読み込む";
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
            <td>${esc(item.date)}</td>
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

  // ---------- Step 2: Category & Learning Dictionary ----------
  let dragSrcIndex = null;

  function renderStep2() {
    if (state.workingItems.length === 0 && state.ledgerItems.some((i) => i.selected)) {
      syncWorkingItemsFromStep1();
    }
    const tbody = $("step2-tbody");
    if (!state.workingItems.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-cell">明細がありません。Step 1 で仕訳帳を読み込むか、手動追加してください。</td></tr>`;
      return;
    }

    tbody.innerHTML = state.workingItems
      .map((item, idx) => {
        const no = idx + 1;
        const confBadge =
          item.confidence === "learned"
            ? `<span class="badge badge-success" title="${esc(item.match_reason)}">学習辞書</span>`
            : item.confidence === "rule"
            ? `<span class="badge badge-info" title="${esc(item.match_reason)}">ルール</span>`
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
        const dateChanged = Boolean(item.source_date && item.date !== item.source_date);
        const dateNote = dateChanged ? `元(仕訳日): ${item.source_date}` : "";

        const payeeChanged = Boolean(item.location && item.payee && item.payee !== item.location);
        const remarksChanged = Boolean(item.summary && item.remarks !== item.summary);

        const isMod = state.modifiedIds.has(item.id);
        return `
          <tr data-item-id="${esc(item.id)}" data-index="${idx}">
            <td class="drag-cell"><span class="drag-handle" title="ドラッグして並び替え">⋮⋮</span><strong>${no}</strong></td>
            <td>
              <div class="date-cell-wrap">
                <input type="date" data-field="date" value="${esc(item.date)}" />
                <a class="btn-date-cal" data-cal-link href="${esc(buildGoogleCalendarDayUrl(item.date))}" target="_blank" rel="noopener" title="この日の Google カレンダーを開く">📅</a>
              </div>
              <div class="source-diff ${dateChanged ? "changed" : ""}" data-diff="date">${esc(dateNote)}</div>
            </td>
            <td>${confBadge}</td>
            <td>
              <input type="text" list="category-datalist" data-field="category" value="${esc(item.category)}" placeholder="出張旅費 等" />
              ${catNote ? `<div class="source-diff">${esc(catNote)}</div>` : ""}
            </td>
            <td>
              <input type="text" data-field="payee" value="${esc(item.payee)}" placeholder="支払先" />
              <div class="source-diff ${payeeChanged ? "changed" : ""}" data-diff="payee">${esc(payeeNote)}</div>
            </td>
            <td>
              <select data-field="has_receipt">
                <option value="有" ${item.has_receipt === "有" ? "selected" : ""}>有</option>
                <option value="無" ${item.has_receipt === "無" ? "selected" : ""}>無</option>
              </select>
            </td>
            <td>
              <select data-field="receipt_type">
                <option value="electronic" ${item.receipt_type === "electronic" ? "selected" : ""}>電子画像</option>
                <option value="paper" ${item.receipt_type === "paper" ? "selected" : ""}>紙</option>
                <option value="none" ${item.receipt_type === "none" ? "selected" : ""}>不要</option>
              </select>
              ${creditNote ? `<div class="source-diff">${esc(creditNote)}</div>` : ""}
            </td>
            <td><input type="number" data-field="amount" value="${Number(item.amount || 0)}" style="text-align:right;" /></td>
            <td>
              <input type="text" data-field="remarks" value="${esc(item.remarks)}" placeholder="駅名・補足" />
              <div class="source-diff ${remarksChanged ? "changed" : ""}" data-diff="remarks">${esc(remarksNote)}</div>
            </td>
            <td>
              <button class="btn ${isMod ? "btn-primary" : "btn-ghost"} btn-sm" data-learn-row="${esc(item.id)}" title="場所・摘要 → 内容・支払先・備考・種別を学習辞書に保存">💾 学習</button>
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

      // In-place updates (NO full re-render on change!) so Tab navigation never loses focus
      tr.querySelectorAll("[data-field]").forEach((input) => {
        input.onchange = () => {
          const field = input.dataset.field;
          item[field] = field === "amount" ? Number(input.value || 0) : input.value;

          if (field === "receipt_type") {
            item.has_receipt = item.receipt_type === "none" ? "無" : "有";
            const hasSel = tr.querySelector('[data-field="has_receipt"]');
            if (hasSel) hasSel.value = item.has_receipt;
          } else if (field === "has_receipt" && item.has_receipt === "無") {
            item.receipt_type = "none";
            const typeSel = tr.querySelector('[data-field="receipt_type"]');
            if (typeSel) typeSel.value = "none";
          } else if (field === "date") {
            const calLink = tr.querySelector("[data-cal-link]");
            if (calLink) calLink.href = buildGoogleCalendarDayUrl(item.date);
            const diffEl = tr.querySelector('[data-diff="date"]');
            if (diffEl) {
              const changed = Boolean(item.source_date && item.date !== item.source_date);
              diffEl.textContent = changed ? `元(仕訳日): ${item.source_date}` : "";
              diffEl.classList.toggle("changed", changed);
            }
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

          state.modifiedIds.add(id);
          const learnBtn = tr.querySelector("[data-learn-row]");
          if (learnBtn) {
            learnBtn.classList.remove("btn-ghost");
            learnBtn.classList.add("btn-primary");
          }
        };
      });

      const learnBtn = tr.querySelector("[data-learn-row]");
      if (learnBtn) {
        learnBtn.onclick = () => learnSingleItem(item);
      }

      // Drag-and-drop reorder via handle only (so text selection inside inputs is never disrupted)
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
      $("learned-count-pill").textContent = String(res.learned_count);
      renderStep2();
      toast(`「${item.payee} → ${item.category}」を学習辞書に保存しました`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function learnAllModified() {
    const targets = state.workingItems.filter((w) => state.modifiedIds.has(w.id));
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

  function renderStep3Items() {
    const tbody = $("step3-items-tbody");
    const linkedMap = getLinkedNosMap();

    if (!state.workingItems.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-cell">明細がありません。Step 1〜2 を完了してください。</td></tr>`;
      return;
    }

    tbody.innerHTML = state.workingItems
      .map((item, idx) => {
        const no = idx + 1;
        const checked = state.checkedItemNos.has(no);
        const isPaper = item.has_receipt === "有" && item.receipt_type === "paper";
        const isNone = item.has_receipt === "無" || item.receipt_type === "none";
        const links = linkedMap.get(no) || [];

        let statusBadge = `<span class="badge badge-warn">未紐づけ</span>`;
        if (isNone) statusBadge = `<span class="badge badge-neutral">不要(無)</span>`;
        else if (isPaper && links.length > 0) statusBadge = `<span class="badge badge-danger">重複注意</span>`;
        else if (isPaper) statusBadge = `<span class="badge badge-info">紙（自動登録）</span>`;
        else if (links.length > 1) statusBadge = `<span class="badge badge-danger">重複(${links.length})</span>`;
        else if (links.length === 1) statusBadge = `<span class="badge badge-success">画像済</span>`;

        return `
          <tr>
            <td>
              <input type="checkbox" data-check-no="${no}" ${checked ? "checked" : ""} ${isPaper || isNone ? "disabled" : ""} />
            </td>
            <td><strong>${no}</strong></td>
            <td>${esc(item.date)}</td>
            <td>
              <div><strong>${esc(item.payee)}</strong></div>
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
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll("[data-check-no]").forEach((cb) => {
      cb.onchange = () => {
        const no = Number(cb.dataset.checkNo);
        if (cb.checked) state.checkedItemNos.add(no);
        else state.checkedItemNos.delete(no);
        updateCheckedItemsSummary();
      };
    });

    tbody.querySelectorAll("[data-step3-type]").forEach((sel) => {
      sel.onchange = () => {
        const no = Number(sel.dataset.step3Type);
        const item = state.workingItems[no - 1];
        if (!item) return;
        item.receipt_type = sel.value;
        item.has_receipt = sel.value === "none" ? "無" : "有";
        if (sel.value !== "electronic") {
          state.checkedItemNos.delete(no);
        }
        renderStep3Items();
        renderReceiptLinks();
      };
    });

    updateCheckedItemsSummary();
  }

  function updateCheckedItemsSummary() {
    const nos = [...state.checkedItemNos].sort((a, b) => a - b);
    $("checked-items-summary").textContent = nos.length
      ? `紐づけ対象：No. ${nos.join(", ")}（${nos.length} 件を1枚の画像にまとめます）`
      : "左の表から紐づける明細にチェックを入れてください。";
  }

  async function refreshReceiptGalleries() {
    try {
      const res = await api("/api/receipts/list");
      state.folderImages = res.folder_images || [];
      state.uploadedImages = res.uploaded_images || [];

      const note = $("folder-status-note");
      if (!res.screenshot_dir) {
        note.textContent = "OneDrive スクショフォルダが未設定です。右上の「⚙️ OneDrive・基本設定」から設定すると自動で画像一覧が表示されます。";
      } else if (!res.folder_exists) {
        note.textContent = `設定フォルダが見つかりません: ${res.screenshot_dir}`;
      } else {
        note.textContent = `監視フォルダ: ${res.screenshot_dir}（${state.folderImages.length} 件）`;
      }

      renderGallery("folder-gallery", state.folderImages);
      renderGallery("upload-gallery", state.uploadedImages);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderGallery(containerId, images) {
    const el = $(containerId);
    if (!images.length) {
      el.innerHTML = `<div class="hint" style="grid-column:1/-1;padding:12px;">画像がありません</div>`;
      return;
    }
    el.innerHTML = images
      .map(
        (img) => `
        <div class="thumb-card ${state.activeImage?.id === img.id ? "selected" : ""}" data-select-img="${esc(img.id)}">
          <img src="${esc(img.url)}" alt="${esc(img.filename)}" loading="lazy" />
          <div class="thumb-name" title="${esc(img.filename)}">${esc(img.filename)}</div>
        </div>
      `
      )
      .join("");

    el.querySelectorAll("[data-select-img]").forEach((card) => {
      card.onclick = () => {
        const all = [...state.folderImages, ...state.uploadedImages];
        const found = all.find((x) => x.id === card.dataset.selectImg);
        if (found) selectActiveImage(found);
      };
    });
  }

  function selectActiveImage(img) {
    state.activeImage = img;
    $("selected-image-bar").classList.remove("hidden");
    $("active-img-preview").src = img.url;
    $("active-img-name").textContent = img.filename;
    renderGallery("folder-gallery", state.folderImages);
    renderGallery("upload-gallery", state.uploadedImages);
  }

  async function uploadFiles(fileList) {
    for (const file of fileList) {
      if (!file.type.startsWith("image/")) continue;
      const fd = new FormData();
      fd.append("file", file);
      try {
        const uploaded = await api("/api/receipts/upload", { method: "POST", body: fd });
        await refreshReceiptGalleries();
        selectActiveImage(uploaded);
        toast(`画像をアップロードしました: ${file.name}`, "success");
      } catch (err) {
        toast(err.message, "error");
      }
    }
  }

  function linkActiveImage() {
    if (!state.activeImage) {
      toast("紐づける画像を選択してください", "error");
      return;
    }
    const nos = [...state.checkedItemNos].sort((a, b) => a - b);
    if (!nos.length) {
      toast("左の明細表から紐づける行にチェックを入れてください", "error");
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
    toast(`No. ${nos.join(", ")} に画像を紐づけました`, "success");
  }

  function renderReceiptLinks() {
    const paperNos = state.workingItems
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
      const refNote =
        nos.length > 1
          ? `No.${nos[0]} に画像添付、No.${nos.slice(1).join(", ")} は「${rid}参照」行として 1行1明細 で出力`
          : `No.${nos[0]} に画像添付（1行1明細）`;
      return `
      <div class="link-card">
        <img src="${esc(link.image_url)}" alt="${esc(link.filename)}" />
        <div class="link-card-body">
          <div class="no-pills">
            <span class="badge badge-success">${rid}</span>
            ${nos.map((n) => `<span class="badge badge-info">No.${n}</span>`).join("")}
          </div>
          <div class="thumb-name" title="${esc(link.filename)}">${esc(link.filename)}</div>
          <div class="source-diff">${esc(refNote)}</div>
        </div>
        <button class="btn btn-danger btn-sm" data-remove-link="${esc(link.id)}">解除</button>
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
            <div class="hint">電子証憑の後ろに 1行1明細 で「紙」と出力されます</div>
          </div>
        </div>
      `);
    }

    container.innerHTML = cards.join("");
    container.querySelectorAll("[data-remove-link]").forEach((btn) => {
      btn.onclick = () => {
        state.receiptLinks = state.receiptLinks.filter((l) => l.id !== btn.dataset.removeLink);
        renderStep3Items();
        renderReceiptLinks();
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
          items: state.workingItems,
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
    const total = state.workingItems.reduce((acc, i) => acc + Number(i.amount || 0), 0);
    const creator = ($("meta-creator").value || "川端").trim();
    const applicant = ($("meta-applicant").value || "冯熙").trim();
    const dept = ($("meta-department").value || "天山アルテック大阪事務所").trim();
    const appDate = $("meta-app-date").value || todayISO();

    $("export-summary-box").innerHTML = `
      <div><span class="hint">出力ファイル名</span><div><strong>${esc($("filename-preview").textContent)}</strong></div></div>
      <div><span class="hint">ファイル作成者</span><div><strong>${esc(creator)}</strong></div></div>
      <div><span class="hint">シート内申請者 ([ 氏 名 ])</span><div><strong>${esc(applicant)}</strong></div></div>
      <div><span class="hint">所属 / 申請日</span><div><strong>${esc(dept)}</strong> / ${esc(appDate)}</div></div>
      <div><span class="hint">明細件数 / 合計</span><div><strong>${state.workingItems.length} 件 / ${fmtYen(total)}</strong></div></div>
    `;
  }

  async function exportExcel() {
    if (!state.workingItems.length) {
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
          items: state.workingItems,
          receipt_links: state.receiptLinks,
          creator_name: $("meta-creator").value.trim(),
          applicant_name: $("meta-applicant").value.trim(),
          department: $("meta-department").value.trim(),
          application_date: $("meta-app-date").value,
          creation_date: $("export-creation-date").value,
          template_path: $("export-template-path").value.trim(),
          output_dir: $("export-output-dir").value.trim(),
        }),
      });

      const box = $("export-result-box");
      box.classList.remove("hidden");
      box.innerHTML = `
        <h3 style="margin-top:0;color:#16a34a;">✅ 経費精算書 Excel を出力しました！</h3>
        <p><strong>保存先：</strong> <code>${esc(res.output_path)}</code></p>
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
      state.pathStatus = meta.path_status;
      const c = meta.config;
      $("cfg-ledger-path").value = c.ledger_path || "";
      $("cfg-ledger-sheet").value = c.ledger_sheet || "记账_日元";
      $("cfg-debit-filter").value = c.default_debit_filter || "应收账款 天山アルテック";
      $("cfg-reports-dir").value = c.reports_dir || "";
      $("cfg-screenshot-dir").value = c.screenshot_dir || "";
      $("cfg-output-dir").value = c.output_dir || "";
      $("cfg-creator-name").value = c.creator_name || "川端";
      $("cfg-applicant-name").value = c.applicant_name || "冯熙";
      $("cfg-department").value = c.department || "天山アルテック大阪事務所";
      $("cfg-addressee").value = c.receipt_addressee || "天山アルテック株式会社";
      $("cfg-web-excel-url").value = c.web_excel_url || "";
      $("cfg-gcal-url").value = c.google_calendar_url || "https://calendar.google.com/calendar/u/0/r";

      renderPathStatus("status-ledger-path", meta.path_status.ledger_path);
      renderPathStatus("status-reports-dir", meta.path_status.reports_dir);
      renderPathStatus("status-screenshot-dir", meta.path_status.screenshot_dir);
      renderPathStatus("status-output-dir", meta.path_status.output_dir);

      $("settings-modal").classList.remove("hidden");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderPathStatus(elId, info) {
    const el = $(elId);
    if (!info || !info.configured) {
      el.textContent = "未設定";
      el.className = "path-status";
    } else if (info.exists) {
      el.textContent = "✅ パス確認OK";
      el.className = "path-status ok";
    } else {
      el.textContent = "⚠️ 指定パスが見つかりません（パスを確認してください）";
      el.className = "path-status ng";
    }
  }

  async function saveSettings() {
    try {
      const res = await api("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ledger_path: $("cfg-ledger-path").value.trim(),
          ledger_sheet: $("cfg-ledger-sheet").value.trim(),
          default_debit_filter: $("cfg-debit-filter").value.trim(),
          reports_dir: $("cfg-reports-dir").value.trim(),
          screenshot_dir: $("cfg-screenshot-dir").value.trim(),
          output_dir: $("cfg-output-dir").value.trim(),
          creator_name: $("cfg-creator-name").value.trim(),
          applicant_name: $("cfg-applicant-name").value.trim(),
          department: $("cfg-department").value.trim(),
          receipt_addressee: $("cfg-addressee").value.trim(),
          web_excel_url: $("cfg-web-excel-url").value.trim(),
          google_calendar_url: $("cfg-gcal-url").value.trim(),
        }),
      });
      state.config = res.config;
      state.pathStatus = res.path_status;
      applyConfigToUI(res.config);
      updateFilenamePreview();
      $("settings-modal").classList.add("hidden");
      toast("設定をローカル config.json に保存しました", "success");
      if (res.config.reports_dir) checkPreviousReports(true);
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function openRulesModal() {
    try {
      const rules = await api("/api/rules");
      state.rules = rules;
      const list = rules.learned_rules || [];
      $("learned-count-pill").textContent = String(list.length);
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
        : `<tr><td colspan="7" class="empty-cell">まだ学習ルールはありません。Step 2 の「💾 学習」で登録できます。</td></tr>`;

      tbody.querySelectorAll("[data-del-rule]").forEach((btn) => {
        btn.onclick = async () => {
          const res = await api(`/api/rules/learned/${btn.dataset.delRule}`, { method: "DELETE" });
          state.rules = res.rules;
          openRulesModal();
          toast("学習ルールを削除しました");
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
    $("btn-check-prev").onclick = () => checkPreviousReports(false);
    $("btn-load-ledger").onclick = loadLedger;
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
    $("btn-sort-step2-date").onclick = () => {
      const sorted = [...state.workingItems].sort((a, b) =>
        (a.date || "").localeCompare(b.date || "")
      );
      reorderWorkingItems(sorted);
      renderStep2();
      toast("日付昇順に並び替えました（同日内の順序は維持されています）", "success");
    };
    $("btn-learn-all-modified").onclick = learnAllModified;
    $("btn-add-manual-row").onclick = () => {
      state.workingItems.push({
        id: `manual_${Date.now()}`,
        is_manual: true,
        date: todayISO(),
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
      });
      renderStep2();
    };

    // Step 3
    $("btn-refresh-images").onclick = refreshReceiptGalleries;
    $("btn-clear-item-selection").onclick = () => {
      state.checkedItemNos.clear();
      renderStep3Items();
    };
    $("btn-link-image").onclick = linkActiveImage;
    $("btn-open-crop").onclick = openCropModal;

    document.querySelectorAll("[data-img-tab]").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll("[data-img-tab]").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
        btn.classList.add("active");
        $(`tab-${btn.dataset.imgTab}`).classList.add("active");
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
