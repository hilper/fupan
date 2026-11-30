import { addDays, symbolInfo } from "../calc.js";
import { todayStr } from "../format.js";
import { field, h, localTimestamp } from "../ui.js";

function marketLabel(candidate) {
  if (candidate.kind === "etf") return "ETF";
  return candidate.market === "HK" ? "港股" : "A 股";
}

const failedLookup = { best: null, candidates: [], notes: ["查詢失敗"] };
export function holdingsImportAction(request) {
  if (request?.status !== "done" && request?.status !== "error") return null;
  const label = request.status === "done"
    ? `持倉截圖已識別，${request.rows?.rows?.length ?? 0} 檔待確認`
    : "持倉截圖識別失敗";
  return h("a", { class: "card action-card", href: "#holdings-import" }, h("strong", null, label));
}

export async function render(root, { db, navigate, toast }) {
  let batch = null;
  let existing = new Set();
  let entries = [];
  let created = 0;
  let readyToConfirm = false;
  const pendingDrafts = new Set();
  const picker = h("input", { type: "file", accept: "image/*", multiple: true, onchange: readFiles });
  const pickerField = field("選擇截圖", picker);
  const introduction = h("p", { class: "lbl" },
    "截圖會上傳到你的私人空間，交給 DeepSeek 識別，識別完立即刪除。可一次選多張（最多 10 張），重疊的會合併。");
  const notice = h("p", { class: "lbl", hidden: true });
  const summary = h("p", { class: "lbl", role: "status" });
  const status = h("p", { class: "form-status", role: "status" });
  const errorText = h("p", { class: "form-error", role: "alert" });
  const list = h("div", { class: "form-stack" });
  const explanation = h("p", { class: "lbl", hidden: true },
    "每檔先記一筆期初持倉：股數與成本價取自截圖，日期為今天。成本價是券商的攤薄成本，之後可匯入『投资回顾』截圖換成詳細成交。");
  const submit = h("button", {
    class: "btn pri", type: "button", hidden: true, disabled: true, onclick: save,
  }, "建立 0 張草稿");
  const clear = h("button", {
    class: "btn", type: "button", hidden: true, onclick: dismiss,
  });
  const controls = h("fieldset", { class: "form-stack plan-form-fields holdings-import", disabled: true },
    pickerField, notice, summary, status, list, explanation, errorText, submit, clear,
  );
  root.append(introduction, controls);

  function selectedEntries() {
    return entries.filter(({ checkbox }) => checkbox.checked && !checkbox.disabled);
  }

  function updateCount() {
    const count = selectedEntries().length;
    const searching = entries.some((entry) => entry.searching);
    let label = `建立 ${count} 張草稿`;
    if (!count && pendingDrafts.size) label = "重送 AI 起草請求";
    else if (!count && readyToConfirm) label = "完成確認";
    submit.textContent = label;
    submit.disabled = searching || !(count || readyToConfirm || pendingDrafts.size);
    clear.disabled = searching;
  }

  async function refreshExisting() {
    const plans = await db.listPlans();
    existing = new Set(plans.filter(({ status }) => status === "draft" || status === "active")
      .map(({ symbol }) => symbol));
  }

  function lookupItem({ name, row }) {
    const price = row.implied_price > 0 ? row.implied_price : row.price;
    return { name: name.value.trim(), ...(price > 0 ? { price } : {}) };
  }

  function appendRow(row) {
    const checkbox = h("input", { type: "checkbox", "aria-label": "選取這檔持倉", onchange: select });
    const name = h("input", { type: "text", value: row.name, autocomplete: "off", oninput: editName });
    const candidate = h("select", { onchange: chooseCandidate });
    const manual = h("input", {
      type: "text", autocomplete: "off", autocapitalize: "characters", placeholder: "例如 002050.SZ",
      oninput: chooseManual,
    });
    const candidateField = field("候選代碼", candidate);
    const manualField = field("手動輸入代碼", manual);
    const chip = h("span", { class: "chip" });
    const retry = h("button", { class: "btn", type: "button", onclick: searchAgain }, "重新查代碼");
    const notes = h("p", { class: "lbl" });
    const duplicate = h("p", { class: "lbl" });
    const warning = h("p", { class: "warn import-warning" });
    const position = h("p", { class: "lbl" });
    const inputs = h("fieldset", { class: "form-stack plan-form-fields" },
      h("div", { class: "holdings-import-row-head" }, checkbox, field("名稱", name)),
      chip, candidateField, manualField, retry,
    );
    list.append(h("section", { class: "card holdings-import-row" },
      inputs,
      position,
      duplicate, notes, warning,
    ));

    const entry = {
      row, name, checkbox, searching: false, created: false, result: null,
      get symbol() {
        return entry.result?.best ?? entry.result?.candidates.find((item) => item.symbol === candidate.value)
          ?? symbolInfo(manual.value);
      },
      refresh,
      applyResult(result) {
        entry.result = result;
        candidate.replaceChildren(h("option", { value: "" }, result?.candidates.length ? "選擇候選代碼" : "無候選代碼"),
          ...(result?.candidates ?? []).map((item) => h("option", { value: item.symbol },
            `${item.symbol} · ${item.name} · ${marketLabel(item)}${item.price == null ? "" : ` · ${item.price}`}`)));
        manual.value = "";
        const best = result?.best;
        if (best) {
          name.value = best.name;
        }
        refresh();
        checkbox.checked = Boolean(best && !checkbox.disabled && !selectedEntries().some(
          (other) => other !== entry && other.symbol.symbol === best.symbol));
        updateCount();
      },
    };
    entries.push(entry);
    refresh();
    return entry;

    function refresh() {
      const symbol = entry.symbol;
      const unit = symbol?.kind === "etf" || symbol?.kind === "lof" ? "份" : "股";
      position.textContent = `${row.quantity ?? "—"} ${unit} · 成本 ${row.cost ?? "—"} · 現價 ${row.price ?? "—"} · 市值 ${row.market_value ?? "—"}`;
      const matched = entry.result?.best;
      const alreadyExists = entry.created || symbol && existing.has(symbol.symbol);
      const hasName = Boolean(name.value.trim());
      checkbox.disabled = entry.searching || !symbol || !hasName || !(row.quantity > 0) ||
        !(row.cost > 0) || Boolean(alreadyExists);
      if (checkbox.disabled) checkbox.checked = false;
      chip.hidden = !matched;
      chip.textContent = matched ? `${matched.symbol} · ${marketLabel(matched)}` : "";
      candidateField.hidden = Boolean(matched);
      candidate.disabled = !entry.result?.candidates.length;
      manualField.hidden = Boolean(matched);
      duplicate.hidden = !alreadyExists;
      duplicate.textContent = alreadyExists ? "已有計劃卡，略過" : "";
      const lookupNotes = [...(entry.result?.notes ?? [])];
      if (matched && matched.name !== row.name) {
        lookupNotes.unshift(`截圖識別為『${row.name}』，已更正`);
      }
      notes.textContent = lookupNotes.join("；");
      notes.hidden = !notes.textContent;
      const flags = row.flags.filter((flag) => flag !== "缺少名稱" || !hasName);
      warning.textContent = flags.join("、");
      warning.hidden = !flags.length;
      retry.hidden = !hasName;
      inputs.disabled = entry.searching || entry.created;
    }

    function select() {
      if (checkbox.checked) {
        for (const other of selectedEntries()) {
          if (other !== entry && other.symbol.symbol === entry.symbol.symbol) other.checkbox.checked = false;
        }
      }
      updateCount();
    }

    function editName() {
      checkbox.checked = false;
      entry.applyResult(null);
    }

    function chooseCandidate() {
      manual.value = "";
      refresh();
      select();
    }

    function chooseManual() {
      candidate.value = "";
      refresh();
      select();
    }

    async function searchAgain() {
      if (entry.searching || controls.disabled) return;
      const item = lookupItem(entry);
      entry.searching = true;
      status.textContent = "查詢代碼中…";
      refresh();
      updateCount();
      let result;
      try {
        [result] = await db.lookupSymbols([item]);
      } catch {
        result = failedLookup;
      } finally {
        entry.searching = false;
        if (root.isConnected) {
          entry.applyResult(result);
          if (!entries.some((other) => other.searching)) status.textContent = "";
        }
      }
    }
  }

  async function readFiles() {
    const files = Array.from(picker.files ?? []);
    if (!files.length || controls.disabled || batch) return;
    picker.value = "";
    errorText.textContent = "";
    if (files.length > 10) {
      errorText.textContent = "一次最多可上傳 10 張截圖";
      return;
    }

    controls.disabled = true;
    notice.textContent = "上傳完成前請留在此頁";
    notice.hidden = false;
    try {
      const paths = await db.uploadHoldingsImages(files, (index, total) => {
        status.textContent = `壓縮並上傳第 ${index}/${total} 張…`;
      });
      status.textContent = "建立識別請求…";
      const request = await db.createHoldingsImport(paths);
      if (!root.isConnected) return;
      await showBatch(request, true);
      schedulePoll();
    } catch (error) {
      status.textContent = "";
      notice.hidden = true;
      errorText.textContent = error.message;
    } finally {
      controls.disabled = false;
    }
  }

  function showPending(request) {
    const elapsed = Date.now() - Date.parse(request.created_at);
    const delayed = elapsed > 10 * 60 * 1000;
    summary.textContent = `${request.status === "queued" ? "排隊中…" : "識別中…"} · 建立於 ${localTimestamp(request.created_at)}`;
    notice.textContent = "比預期久，伺服器會自動重試";
    notice.hidden = !delayed;
  }

  async function showBatch(request, justUploaded = false) {
    if (!root.isConnected) return;
    const review = request?.status === "done";
    if (review) {
      await refreshExisting();
      if (!root.isConnected) return;
    }
    batch = request;
    introduction.hidden = pickerField.hidden = Boolean(request);
    list.replaceChildren();
    entries = [];
    created = 0;
    readyToConfirm = false;
    pendingDrafts.clear();
    summary.textContent = status.textContent = errorText.textContent = "";
    notice.hidden = true;
    explanation.hidden = submit.hidden = !review || !request.rows?.rows?.length;
    clear.hidden = !review && request?.status !== "error";

    if (review) {
      const { rows, image_count, duplicates, failed_images } = request.rows;
      summary.textContent = `已識別 ${image_count} 張截圖，共 ${rows.length} 檔（重疊 ${duplicates} 檔已合併）`;
      if (failed_images > 0) summary.textContent += `，${failed_images} 張識別失敗，可稍後重新上傳`;
      for (const row of rows) {
        const entry = appendRow({ ...row, implied_price: null });
        entry.applyResult(row.lookup ?? null);
      }
      clear.textContent = "放棄這批";
    } else if (request?.status === "error") {
      errorText.textContent = request.error ?? "截圖識別失敗";
      clear.textContent = "關閉，重新上傳";
    } else if (request) {
      status.textContent = justUploaded
        ? "已上傳，伺服器識別中（約 1 分鐘）。可以離開，完成後首頁會提示。"
        : "伺服器識別中…";
      showPending(request);
    }
    updateCount();
  }

  function schedulePoll() {
    if (!root.isConnected || !["queued", "running"].includes(batch?.status)) return;
    setTimeout(async () => {
      if (!root.isConnected) return;
      try {
        const request = await db.getHoldingsImport(batch.id);
        if (!root.isConnected) return;
        if (["queued", "running"].includes(request?.status)) {
          batch = request;
          errorText.textContent = "";
          showPending(request);
        } else if (!request || ["confirmed", "dismissed"].includes(request.status)) {
          await showBatch(await db.openHoldingsImport());
        } else {
          await showBatch(request);
        }
      } catch (error) {
        if (root.isConnected) errorText.textContent = error.message;
      }
      schedulePoll();
    }, 4000);
  }

  async function dismiss() {
    if (controls.disabled || !batch) return;
    controls.disabled = true;
    try {
      await db.closeHoldingsImport(batch.id, "dismissed");
      if (root.isConnected) await showBatch(null);
    } catch (error) {
      errorText.textContent = error.message;
    } finally {
      controls.disabled = false;
    }
  }

  async function requestDraft(id) {
    pendingDrafts.add(id);
    await db.requestPlanDraft(id);
    pendingDrafts.delete(id);
  }

  async function save() {
    if (controls.disabled || submit.disabled) return;
    controls.disabled = true;
    status.textContent = "建立草稿中…";
    errorText.textContent = "";
    const today = todayStr();
    try {
      await refreshExisting();
      for (const entry of entries) entry.refresh();
      const selected = selectedEntries();
      if (!selected.length && !pendingDrafts.size && !readyToConfirm) return;
      for (const id of pendingDrafts) {
        await requestDraft(id);
      }
      for (const entry of selected) {
        if (!root.isConnected) return;
        const { row, name, symbol } = entry;
        const draft = await db.createDraft({
          symbol: symbol.symbol, name: name.value.trim(), market: symbol.market,
          origin: "backfill", role: "觀察", sector: symbol.kind === "etf" ? "ETF" : "",
          opening_quantity: row.quantity, opening_cost: row.cost, opening_date: today,
          next_review_date: addDays(today, 30),
        });
        created += 1;
        entry.created = true;
        existing.add(symbol.symbol);
        await requestDraft(draft.id);
      }
      readyToConfirm = true;
      await db.closeHoldingsImport(batch.id, "confirmed");
      if (root.isConnected) {
        toast(`已建立 ${created} 張草稿`);
        navigate("#holdings");
      }
    } catch (error) {
      errorText.textContent = `已建立 ${created} 張草稿。${error.message}`;
    } finally {
      status.textContent = "";
      controls.disabled = false;
      for (const entry of entries) entry.refresh();
      updateCount();
    }
  }

  const request = await db.openHoldingsImport();
  if (!root.isConnected) return;
  await showBatch(request);
  controls.disabled = false;
  schedulePoll();
}
