import { api, ApiError, type ImportSummary, type Preview, type PreviewTransaction, type Progress } from "./lib/api.ts";
import { $, button, el, plural, setBusy, setMessage } from "./lib/dom.ts";
import { formatAmount, formatDate, formatFileSize, formatMoney, titleCase } from "./lib/format.ts";
import { buildMappingForm, exactPattern, type MappingValues } from "./lib/mapping_form.ts";
import { accessToken, SignedOutError, signIn, signOut } from "./lib/session.ts";
import { loadSettings, setUpSettings } from "./lib/settings_view.ts";
import { normalizeVendor } from "../../supabase/functions/_shared/toshl_importer/vendor_normalizer.ts";

type Kind = "expense" | "income";
type UnmappedGroup = Preview["unmapped"][number];
type View = "loading" | "login" | "settings" | "upload" | "preview" | "importing" | "success";

interface Config {
  mode: "hosted" | "fake" | "local-real";
  missing_settings: string[];
  interrupted: { session_id: string; created: number } | null;
}

const MODE_LABELS = { hosted: "", fake: "Local · Fake Toshl", "local-real": "Local · Real Toshl" };
const FALLBACK_CATEGORY = { expense: "Purchases", income: "Other" };
const SOURCE_ICONS: Record<string, string> = { Wealthsimple: "WS", Canonical: "JSON" };
// Trying the same import again cannot fix these.
const NEEDS_REVIEW = [
  "preview_changed",
  "unmapped_vendors",
  "incomplete_mappings",
  "missing_categories",
  "no_transactions",
];
const SLOW_AFTER_MS = 8_000;

const state = {
  config: null as Config | null,
  files: [] as File[],
  preview: null as Preview | null,
  excludedRows: new Set<number>(),
  refreshing: false,
  // The server may have changed since this preview was made. It cannot be
  // approved until a refresh succeeds.
  stale: false,
  // Goes up with every upload, so that late answers for an older one are
  // recognised.
  generation: 0,
  // Where to continue after signing in again.
  returnTo: null as View | null,
  // Whether closing the settings goes back to an open review.
  settingsFromReview: false,
  // Mappings waiting in this browser, by normalized vendor.
  drafts: new Map<string, MappingValues>(),
  editing: new Set<string>(),
  saving: new Set<string>(),
  draftErrors: new Map<string, string>(),
  // Forms stay the same elements across renders, so typing is never lost.
  forms: new Map<string, HTMLElement>(),
};

const parseBtn = $<HTMLButtonElement>("parse-btn");
const approveBtn = $<HTMLButtonElement>("approve-btn");
const bulkSaveBtn = $<HTMLButtonElement>("bulk-save-btn");
const fileInput = $<HTMLInputElement>("file-input");
const filterInput = $<HTMLInputElement>("filter-input");
const cutDateInput = $<HTMLInputElement>("cut-date");
const cutDateClear = $<HTMLButtonElement>("cut-date-clear");
const dropzone = $("dropzone");
const uploadStatus = $("upload-status");
const uploadError = $("upload-error");
const approveNote = $("approve-note");
const cutDateStatus = $("cut-date-status");
const mappingModal = $("mapping-modal");
const importProgress = $<HTMLProgressElement>("import-progress");

/* Navigation and account */

function showView(name: View): void {
  document.querySelectorAll(".view").forEach((view) => {
    view.classList.toggle("is-active", view.id === `view-${name}`);
  });
  const signedIn = name !== "login" && name !== "loading";
  $("settings-btn").hidden = !signedIn || name === "importing" || name === "settings";
  $("sign-out-btn").hidden = !signedIn || name === "importing";
  window.scrollTo({ top: 0, behavior: "instant" });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

function showToast(message: string): void {
  setMessage($("toast"), message);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => setMessage($("toast"), ""), 4000);
}

function currentView(): View {
  return document.querySelector(".view.is-active")!.id.replace("view-", "") as View;
}

// Returns true when the error takes over the page: a lost sign-in, or an import
// that turns out to have finished.
function tookOver(error: unknown): boolean {
  if (error instanceof ApiError && error.code === "import_finished") {
    showSummary(error.details as ImportSummary);
    return true;
  }
  if (!(error instanceof SignedOutError)) return false;

  const view = currentView();
  if (view !== "login" && view !== "loading") state.returnTo = view === "importing" ? "preview" : view;
  setMessage($("login-error"), error.message);
  showView("login");
  return true;
}

function errorText(error: unknown): string {
  const { message } = error as Error;
  const details = error instanceof ApiError && Array.isArray(error.details) ? error.details : [];
  const files = details.filter((detail) => detail?.name && detail?.message);
  return [message, ...files.map((detail) => `${detail.name}: ${detail.message}.`)].join(" ");
}

async function start(): Promise<void> {
  showView("loading");
  $("loading-status").textContent = "Loading";
  $("loading-retry").hidden = true;

  try {
    await accessToken();
  } catch (error) {
    setMessage($("login-error"), "");
    if (error instanceof SignedOutError) return showView("login");
    return failStart(error);
  }

  try {
    await loadConfig();
    if (state.config!.missing_settings.length > 0) await openSettings();
    else showView("upload");
  } catch (error) {
    if (!tookOver(error)) failStart(error);
  }
}

function failStart(error: unknown): void {
  $("loading-status").textContent = (error as Error).message;
  $("loading-retry").hidden = false;
}

async function loadConfig(): Promise<void> {
  const config = await api<Config>("/api/config");
  state.config = config;
  setMessage($("env-pill"), MODE_LABELS[config.mode]);
  $("real-banner").hidden = config.mode !== "local-real";
  $("resume-banner").hidden = !config.interrupted;

  if (config.interrupted) {
    const { created } = config.interrupted;
    $("resume-note").textContent = created === 0
      ? "Some entries may be in Toshl. Resuming checks before creating anything."
      : `${plural(created, "entry", "entries")} ${created === 1 ? "is" : "are"} already in Toshl. ` +
        "Resuming will not repeat them.";
  }
}

async function openSettings(): Promise<void> {
  try {
    await loadSettings(state.config?.missing_settings ?? []);
    $("settings-back").hidden = (state.config?.missing_settings.length ?? 0) > 0;
    if (currentView() !== "settings") state.settingsFromReview = currentView() === "preview";
    showView("settings");
  } catch (error) {
    if (!tookOver(error)) showToast((error as Error).message);
  }
}

async function submitLogin(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const submit = $<HTMLButtonElement>("login-btn");
  const password = $<HTMLInputElement>("login-password");
  setMessage($("login-error"), "");
  submit.disabled = true;
  submit.textContent = "Signing in...";

  try {
    await signIn($<HTMLInputElement>("login-email").value.trim(), password.value);
    password.value = "";
    // Signing in again after a lost session continues where it was lost.
    const { returnTo } = state;
    state.returnTo = null;
    if (returnTo && returnTo !== "success" && (returnTo !== "preview" || state.preview)) {
      await loadConfig();
      renderUnmapped();
      showView(returnTo);
    } else {
      await start();
    }
  } catch (error) {
    setMessage($("login-error"), (error as Error).message);
  } finally {
    submit.disabled = false;
    submit.textContent = "Sign in";
  }
}

/* Upload */

function renderFiles(): void {
  const items = state.files.map((file) => {
    const kind = file.name.toLowerCase().endsWith(".json") ? "JSON" : "CSV";
    const icon = el("span", "file-icon", kind);
    icon.setAttribute("aria-hidden", "true");

    return el(
      "li",
      "file-item",
      icon,
      el(
        "div",
        "",
        el("div", "file-name", file.name),
        el("div", "file-meta", `${kind} · ${formatFileSize(file.size)}`),
      ),
      el("span", "file-badge", kind),
      button("×", "icon-btn", () => {
        state.files = state.files.filter((entry) => entry !== file);
        renderFiles();
      }, `Remove ${file.name}`),
    );
  });

  $("file-list").replaceChildren(...items);
  $("file-panel").hidden = state.files.length === 0;
  parseBtn.disabled = state.files.length === 0;
  setBusy(
    uploadStatus,
    state.files.length === 0 ? "No files selected" : `${plural(state.files.length, "statement")} selected`,
    false,
  );
}

function addFiles(incoming: Iterable<File>): void {
  const errors: string[] = [];

  for (const file of incoming) {
    if (!/\.(csv|json)$/i.test(file.name)) {
      errors.push(`${file.name} is not a CSV or JSON file.`);
    } else if (file.size > 5 * 1024 * 1024) {
      errors.push(`${file.name} is larger than 5 MB.`);
    } else if (!state.files.some((entry) => entry.name === file.name && entry.size === file.size)) {
      state.files.push(file);
    }
  }

  setMessage(uploadError, errors.join(" "));
  fileInput.value = "";
  renderFiles();
}

function clearFiles(): void {
  state.files = [];
  setMessage(uploadError, "");
  fileInput.value = "";
  renderFiles();
}

async function submitPreview(): Promise<void> {
  const body = new FormData();
  state.files.forEach((file) => body.append("files[]", file, file.name));

  await openPreview("Uploading", (onProgress) =>
    api<Preview>("/api/preview", { method: "POST", body, onProgress }));
}

async function resumeImport(): Promise<void> {
  const interrupted = state.config?.interrupted;
  if (!interrupted) return;

  await openPreview("Opening the unfinished import", (onProgress) =>
    api<Preview>(`/api/sessions/${interrupted.session_id}/refresh`, {
      method: "POST",
      body: { reload: true },
      onProgress,
    }));
}

async function openPreview(
  firstStep: string,
  load: (onProgress: (progress: Progress) => void) => Promise<Preview>,
): Promise<void> {
  const resumeBtn = $<HTMLButtonElement>("resume-btn");
  state.generation += 1;
  parseBtn.disabled = true;
  resumeBtn.disabled = true;
  parseBtn.textContent = "Reviewing...";
  setMessage(uploadError, "");
  setBusy(uploadStatus, firstStep, true);

  try {
    const preview = await load((progress) => {
      if (progress.type === "step") setBusy(uploadStatus, progress.message, true);
    });

    clearDrafts();
    state.forms.clear();
    state.saving.clear();
    setRefreshing(false);
    setMessage($("bulk-error"), "");
    state.excludedRows = new Set(preview.excluded_rows);
    filterInput.value = "";
    applyPreview(preview);
    showView("preview");
  } catch (error) {
    // The review behind this page may have missed an answer.
    state.stale = true;
    state.saving.clear();
    setRefreshing(false);
    renderUnmapped();
    if (!tookOver(error)) setMessage(uploadError, errorText(error));
  } finally {
    parseBtn.textContent = "Review statements";
    resumeBtn.disabled = false;
    renderFiles();
  }
}

/* Review */

function applyPreview(preview: Preview): void {
  state.preview = preview;
  state.stale = false;

  // A draft only makes sense while its vendor is still unmapped.
  const known = new Set(preview.unmapped.map((group) => group.normalized));
  for (const collection of [state.drafts, state.draftErrors, state.forms, state.editing]) {
    [...collection.keys()].forEach((key) => {
      if (!known.has(key)) collection.delete(key);
    });
  }

  $("tag-suggestions").replaceChildren(...preview.tag_suggestions.map((tag) => new Option(tag, tag)));
  renderPreviewFiles(preview);
  renderUnmapped();
  renderTransactions();
  renderCategoryProblems(preview);
  renderCutDate(preview);
  $("partial-warning").hidden = !preview.files.some((file) => file.partial);
  $("mapped-section").hidden = !["ready", "incomplete_mappings"].includes(preview.status) ||
    preview.transactions.length === 0;
  renderTotals();
}

function renderPreviewFiles(preview: Preview): void {
  const items = preview.files.map((file) => {
    const [bank] = file.source.split(" ");
    const icon = el("span", `file-icon is-${bank.toLowerCase()}`, SOURCE_ICONS[bank] ?? bank.slice(0, 4).toUpperCase());
    icon.setAttribute("aria-hidden", "true");

    const meta = [
      file.source,
      plural(file.transactions, "transaction"),
      ...(file.skipped.length > 0 ? [`${file.skipped.length} skipped`] : []),
      ...file.owners,
      ...file.accounts,
    ].join(" · ");
    const item = el(
      "li",
      "preview-file",
      icon,
      el("div", "preview-file-body", el("div", "file-name", file.name), el("div", "file-meta", meta)),
    );

    if (file.skipped.length > 0) {
      const list = el(
        "ul",
        "skipped-list",
        ...file.skipped.map((row) => el("li", "", `Row ${row.row}: ${row.reason}`)),
      );
      list.hidden = true;
      const toggle = button("View skipped", "ghost skipped-toggle", () => {
        list.hidden = !list.hidden;
        toggle.textContent = list.hidden ? "View skipped" : "Hide skipped";
      });
      item.append(toggle, list);
    }

    return item;
  });

  $("preview-files").replaceChildren(...items);
}

// The server's totals, minus what is excluded in this browser.
function displayStats(preview: Preview) {
  const stats = { ...preview.stats, excluded: 0 };

  for (const row of preview.transactions) {
    if (!state.excludedRows.has(row.row_index) || row.status === "ignore") continue;

    stats.excluded += 1;
    if (row.account_amount < 0) stats.refunds += row.account_amount;
    else stats.expenses -= row.account_amount;
    if (row.status === "create") stats.to_create -= 1;
    else stats.skipped -= 1;
  }

  return { ...stats, expenses: Math.max(0, stats.expenses), refunds: Math.max(0, stats.refunds) };
}

function renderTotals(): void {
  const { preview } = state;
  if (!preview) return;
  const stats = displayStats(preview);

  $("stat-files").textContent = String(stats.statements);
  $("stat-txns").textContent = String(stats.transactions);
  $("stat-expenses").textContent = formatMoney(stats.expenses, preview.base_currency);
  $("stat-refunds").textContent = formatMoney(stats.refunds, preview.base_currency);
  $("preview-sub").textContent = `${plural(stats.statements, "statement")} detected. ` +
    `Review ${plural(stats.transactions, "transaction")} and their Toshl translation before importing.`;
  $("mapped-count").textContent = plural(preview.transactions.length, "transaction");
  $("mapped-summary").textContent =
    `${stats.to_create} to create · ${stats.skipped} skipped · ${stats.ignored} ignored · ${stats.excluded} excluded`;
  updateReviewState();
}

function updateReviewState(): void {
  const { preview } = state;
  if (!preview) return;

  const { transactions, status, unmapped } = preview;
  const allExcluded = transactions.length > 0 && transactions.every((row) => state.excludedRows.has(row.row_index));
  const ready = status === "ready" && transactions.length > 0 && !allExcluded;
  const allStaged = unmapped.length > 0 && unmapped.every((group) => state.drafts.has(group.normalized));

  approveBtn.disabled = !ready || state.refreshing || state.stale;
  $("preflight-ok").hidden = !ready || state.stale;
  $("refresh-btn").hidden = !state.stale || state.refreshing;

  let note = "Everything is ready. Nothing is sent until you approve.";
  if (state.refreshing) note = "Updating preview...";
  else if (state.stale) note = "This preview may be out of date. Refresh it to continue.";
  else if (status === "empty") note = emptyMessage(preview);
  else if (status === "incomplete_mappings") note = "Add the missing category to your mappings to continue.";
  else if (status === "missing_categories") note = "Create missing Toshl categories to continue.";
  else if (status === "needs_mapping") {
    note = allStaged ? "Press Save all mappings to apply your staged mappings." : "Resolve missing mappings to continue.";
  } else if (allExcluded) note = "All transactions are excluded. Restore at least one to import.";
  approveNote.textContent = note;

  $("mapped-pending").hidden = !["needs_mapping", "missing_categories"].includes(status);
  let pending = "Create the missing Toshl categories to run duplicate checks and review the Toshl translation.";
  if (status === "needs_mapping") {
    const mapped = transactions.length > 0 ? `${plural(transactions.length, "mapped transaction")} ready. ` : "";
    pending = allStaged
      ? "Save all mappings to run duplicate checks and review the Toshl translation."
      : `${mapped}Resolve ${plural(unmapped.length, "vendor")} to run duplicate checks and review the Toshl translation.`;
  }
  $("mapped-pending-note").textContent = pending;
}

function emptyMessage(preview: Preview): string {
  return preview.cut_date ? `No transactions on or after ${preview.cut_date}.` : "No transactions to import.";
}

function renderCutDate(preview: Preview): void {
  cutDateInput.value = preview.cut_date ?? "";
  cutDateClear.hidden = !preview.cut_date;

  let message = "All parsed transactions are included.";
  if (preview.status === "empty") message = emptyMessage(preview);
  else if (preview.cut_date) {
    message = `Showing transactions on or after ${preview.cut_date}. ` +
      `${plural(preview.filtered_out, "older transaction")} excluded.`;
  }
  setBusy(cutDateStatus, message, false);
}

function renderCategoryProblems(preview: Preview): void {
  const container = $("missing-categories");
  const { incomplete_mappings: incomplete, missing_categories: missing } = preview;
  container.hidden = incomplete.length + missing.length === 0;
  container.replaceChildren();
  if (container.hidden) return;

  if (incomplete.length > 0) {
    container.append(
      el(
        "div",
        "",
        el("strong", "", "Some mappings need another category."),
        el("span", "", " Press Edit on one of their transactions below."),
        el(
          "ul",
          "missing-list",
          ...incomplete.map(({ vendor, type }) =>
            el("li", "", `${vendor} has no ${type} category, and this statement has ${type} from it`)
          ),
        ),
      ),
    );
    return;
  }

  const retry = button("Check again", "secondary", async () => {
    retry.disabled = true;
    retry.textContent = "Checking...";
    if (await refreshPreview({ reload: true })) showToast("Preview updated from Toshl.");
    retry.disabled = false;
    retry.textContent = "Check again";
  });

  container.replaceChildren(
    el(
      "div",
      "",
      el("strong", "", "Missing Toshl categories."),
      el("span", "", " Create them in Toshl, then check again."),
      el(
        "ul",
        "missing-list",
        ...missing.map(({ name, type }) => el("li", "", `${name} (${type})`)),
      ),
    ),
    retry,
  );
}

function setRefreshing(refreshing: boolean): void {
  state.refreshing = refreshing;
  cutDateInput.disabled = refreshing;
  cutDateClear.disabled = refreshing;
}

async function refreshPreview(body: { cut_date?: string | null; reload?: boolean }): Promise<boolean> {
  if (!state.preview || state.refreshing) return false;

  const { generation } = state;
  setRefreshing(true);
  setBusy(cutDateStatus, "Updating preview", true);
  updateReviewState();

  try {
    const preview = await api<Preview>(`/api/sessions/${state.preview.session_id}/refresh`, {
      method: "POST",
      body,
      onProgress: (progress) => {
        if (progress.type === "step" && generation === state.generation) {
          setBusy(cutDateStatus, progress.message, true);
        }
      },
    });
    if (generation !== state.generation) return false;
    applyPreview(preview);
    return true;
  } catch (error) {
    if (generation !== state.generation) return false;
    // The server may have saved the change before it failed.
    state.stale = true;
    renderCutDate(state.preview);
    if (!tookOver(error)) showToast((error as Error).message);
    return false;
  } finally {
    if (generation === state.generation) setRefreshing(false);
    updateReviewState();
  }
}


async function changeCutDate(cutDate: string | null): Promise<void> {
  if (await refreshPreview({ cut_date: cutDate })) {
    showToast(cutDate ? `Cut date set to ${cutDate}.` : "Cut date cleared.");
  }
}

/* Mappings */

function clearDrafts(): void {
  state.drafts.clear();
  state.editing.clear();
  state.draftErrors.clear();
}

function forgetForm(key: string): void {
  state.editing.delete(key);
  state.draftErrors.delete(key);
  state.forms.delete(key);
}

function categoriesFor(kind: Kind): string[] {
  const names = kind === "income" ? state.preview?.income_categories : state.preview?.categories;
  return names?.length ? names : [FALLBACK_CATEGORY[kind]];
}

function renderUnmapped(): void {
  const groups = state.preview?.unmapped ?? [];
  const unsaved = groups.filter((group) => !state.drafts.has(group.normalized));
  const transactions = unsaved.reduce((sum, group) => sum + group.rows.length, 0);
  const staged = groups.length - unsaved.length;

  $("needs-mapping-section").hidden = groups.length === 0;
  $("unmapped-count").textContent = `${plural(unsaved.length, "vendor")} · ${plural(transactions, "transaction")}`;
  setMessage(
    $("staged-note"),
    staged > 0
      ? `${plural(staged, "mapping")} staged in this browser. A reload clears them; press Save all mappings to keep them.`
      : "",
  );
  $("unmapped-list").replaceChildren(...groups.map(unmappedCard));
  renderBulkBar();
  updateReviewState();
}

function unmappedCard(group: UnmappedGroup): HTMLElement {
  const { base_currency } = state.preview!;
  const key = group.normalized;
  const draft = state.drafts.get(key);
  const staged = draft !== undefined && !state.editing.has(key);
  const total = group.rows.reduce((sum, row) => sum + row.account_amount, 0);
  const meta = [
    plural(group.rows.length, "transaction"),
    formatMoney(total, base_currency),
    ...(group.owner ? [group.owner] : []),
  ].join(" · ");

  const card = el(
    "div",
    staged ? "unmapped-card is-staged" : "unmapped-card",
    el(
      "div",
      "unmapped-head",
      el("div", "", el("strong", "unmapped-title", key), el("span", "unmapped-meta", meta)),
      el("p", "unmapped-raw", `Raw: ${group.raw}`),
    ),
    el(
      "div",
      "unmapped-rows",
      ...group.rows.map((row) =>
        el("span", "unmapped-row", `${formatDate(row.date)} · ${formatAmount(row.amount, row.currency, base_currency)}`)
      ),
    ),
    staged ? stagedSummary(group, draft) : mappingForm(group, draft),
  );

  if (staged && state.draftErrors.has(key)) {
    const error = el("p", "form-error staged-error", state.draftErrors.get(key)!);
    error.setAttribute("role", "alert");
    card.append(error);
  }

  return card;
}

function mappingForm(group: UnmappedGroup, draft: MappingValues | undefined): HTMLElement {
  const key = group.normalized;
  const existing = state.forms.get(key);
  if (existing) return existing;

  // Money coming in from a shop is a refund. In a bank account it is income.
  const income = group.owner !== null && group.rows.some((row) => row.amount < 0);
  const expense = !income || group.rows.some((row) => row.amount > 0);
  const incomeNames = categoriesFor("income");
  const vendor = draft?.vendor ?? titleCase(key);
  const form = buildMappingForm({
    vendor,
    category: draft?.category ?? categoriesFor("expense")[0],
    income_category: draft?.income_category ??
      (expense ? "" : incomeNames.includes("Other") ? "Other" : incomeNames[0]),
    expense: expense ? { names: categoriesFor("expense") } : undefined,
    income: income ? { names: incomeNames, none: expense ? "Treat as a refund" : undefined } : undefined,
    example: key,
    tags: draft?.tags ?? [vendor],
    match: draft?.match ?? exactPattern(key),
    requireTags: true,
    submitLabel: draft ? "Update draft" : "Stage mapping",
    error: state.draftErrors.get(key),
    onSubmit: (values) => {
      state.drafts.set(key, values);
      forgetForm(key);
      setMessage($("bulk-error"), "");
      rememberTags(values.tags);
      renderUnmapped();
    },
    onCancel: draft && (() => {
      state.forms.delete(key);
      state.editing.delete(key);
      renderUnmapped();
    }),
  });

  state.forms.set(key, form);
  return form;
}

function stagedSummary(group: UnmappedGroup, draft: MappingValues): HTMLElement {
  const key = group.normalized;
  const copy = el(
    "div",
    "staged-copy",
    el("strong", "", draft.vendor),
    el("span", "staged-meta", [draft.category, draft.income_category, draft.tags.join(", ")].filter(Boolean).join(" · ")),
  );

  if (state.saving.has(key)) {
    const saving = el("span", "hint saving-note");
    setBusy(saving, "Saving", true);
    return el("div", "staged-summary", copy, saving);
  }

  const edit = button("Edit draft", "secondary", () => {
    state.editing.add(key);
    renderUnmapped();
  }, `Edit draft for ${key}`);
  const remove = button("Remove draft", "ghost", () => {
    state.drafts.delete(key);
    forgetForm(key);
    setMessage($("bulk-error"), "");
    renderUnmapped();
  }, `Remove draft for ${key}`);

  return el("div", "staged-summary", copy, el("div", "staged-actions", edit, remove));
}

function renderBulkBar(): void {
  const { size: saving } = state.saving;
  const waiting = state.drafts.size - saving;

  $("bulk-bar").hidden = state.drafts.size === 0;
  $("needs-mapping-section").setAttribute("aria-busy", String(saving > 0));
  setBusy(
    $("bulk-bar-count"),
    saving > 0
      ? `Saving ${plural(saving, "mapping")}${waiting > 0 ? ` · ${waiting} more staged` : ""}`
      : `${plural(waiting, "mapping")} ready`,
    saving > 0,
  );
  bulkSaveBtn.disabled = saving > 0 || waiting === 0;
  bulkSaveBtn.textContent = saving > 0 ? "Saving..." : "Save all mappings";
}

function rememberTags(tags: string[]): void {
  const { preview } = state;
  if (!preview) return;

  const known = new Set(preview.tag_suggestions.map((tag) => tag.toLowerCase()));
  const added = tags.map((tag) => tag.toLowerCase()).filter((tag) => !known.has(tag));
  preview.tag_suggestions.push(...added);
  $("tag-suggestions").append(...added.map((tag) => new Option(tag, tag)));
}

// The server rejected the mapping itself. After any other failure it may have
// been saved.
function changedNothing(error: unknown): boolean {
  return error instanceof ApiError && ["invalid_mapping", "duplicate_match"].includes(error.code);
}

// Only the drafts in this batch are locked. Other cards stay editable, and
// anything staged meanwhile waits for the next save.
async function saveAllDrafts(): Promise<void> {
  const { preview } = state;
  if (!preview || state.saving.size > 0 || state.drafts.size === 0) return;

  const { generation } = state;
  const batch = [...state.drafts];
  state.saving = new Set(batch.map(([key]) => key));
  state.draftErrors.clear();
  batch.forEach(([key]) => forgetForm(key));
  setMessage($("bulk-error"), "");
  renderUnmapped();

  let saved = "";

  try {
    const { applied, skipped } = await api<{ applied: number; skipped: number }>("/api/mappings/bulk", {
      method: "POST",
      body: {
        session_id: preview.session_id,
        rules: batch.map(([, draft]) => draft),
      },
    });
    saved = `${plural(applied, "mapping")} saved${skipped > 0 ? `, ${skipped} already existed` : ""}`;

    const updated = await api<Preview>(`/api/sessions/${preview.session_id}/refresh`, { method: "POST", body: {} });
    if (generation !== state.generation) return;
    state.saving.clear();
    applyPreview(updated);
    showToast(`${saved}. Preview updated.`);
  } catch (error) {
    if (generation !== state.generation) return;
    state.saving.clear();
    if (!changedNothing(error)) state.stale = true;

    if (error instanceof ApiError && !saved && Array.isArray(error.details)) {
      const vendors = new Map(batch.map(([key, draft]) => [draft.match, key]));
      error.details.forEach(({ match, message }) => state.draftErrors.set(vendors.get(match) ?? match, message));
    }
    if (!tookOver(error)) {
      const { message } = error as Error;
      setMessage(
        $("bulk-error"),
        saved ? `${saved}, but the preview was not updated: ${message} Press Save all mappings to try again.` : message,
      );
    }
    renderUnmapped();
  }
}

function openMappingModal(row: PreviewTransaction): void {
  const { preview } = state;
  const { mapping } = row;
  if (!preview || !mapping) return;

  const affected = preview.transactions.filter((other) => other.mapping?.rule_id === mapping.rule_id).length;
  const { generation } = state;
  $("mapping-modal-sub").textContent =
    `Applies to ${plural(affected, "transaction")} in this import. Changes apply to future imports too.`;

  const form = buildMappingForm({
    vendor: mapping.vendor,
    category: mapping.category,
    income_category: mapping.income_category,
    expense: { names: categoriesFor("expense"), none: "None" },
    income: { names: categoriesFor("income"), none: "None, treat as a refund" },
    example: normalizeVendor(row.raw_vendor),
    tags: mapping.tags,
    match: mapping.match,
    submitLabel: "Save mapping",
    onCancel: closeMappingModal,
    onSubmit: async (values) => {
      try {
        const updated = await api<Preview>("/api/mappings", {
          method: "POST",
          body: {
            ...values,
            session_id: preview.session_id,
            rule_id: mapping.rule_id,
            expected_match: mapping.match,
          },
        });
        if (generation === state.generation) applyPreview(updated);
      } catch (error) {
        if (!changedNothing(error)) {
          state.stale = true;
          updateReviewState();
        }
        if (!tookOver(error)) throw error;
        closeMappingModal();
        return;
      }
      closeMappingModal();
      if (state.preview !== preview) showToast(`Mapping updated for ${values.vendor}. Preview updated.`);
    },
  });

  $("modal-form-body").replaceChildren(form);
  mappingModal.hidden = false;
  document.body.classList.add("modal-open");
  form.querySelector("input")?.focus();
}

function closeMappingModal(): void {
  mappingModal.hidden = true;
  $("modal-form-body").replaceChildren();
  document.body.classList.remove("modal-open");
}

/* Transactions */

function renderTransactions(): void {
  const transactions = state.preview?.transactions ?? [];
  const query = filterInput.value.trim().toLowerCase();
  const visible = transactions.filter((row) =>
    [row.raw_vendor, row.vendor, row.category, ...row.tags].join(" ").toLowerCase().includes(query)
  );

  $("txn-body").replaceChildren(...visible.map(transactionRow));
  setMessage($("table-empty"), visible.length === 0 ? "No transactions match that filter." : "");
}

function transactionRow(row: PreviewTransaction): HTMLTableRowElement {
  const { base_currency, refund_category } = state.preview!;
  const excluded = state.excludedRows.has(row.row_index);
  const name = row.vendor || row.raw_vendor;
  const actions = el("td", "row-actions");

  if (row.mapping) {
    actions.append(
      button("Edit", "ghost edit-mapping", () => openMappingModal(row), `Edit mapping for ${name}`),
      button(excluded ? "Restore" : "Exclude", "ghost exclude-mapping", () => {
        if (!state.excludedRows.delete(row.row_index)) state.excludedRows.add(row.row_index);
        renderTransactions();
        renderTotals();
      }, `${excluded ? "Restore" : "Exclude"} ${name}`),
    );
  }

  const line = el(
    "tr",
    excluded ? "is-excluded" : "",
    el("td", "date", formatDate(row.date)),
    el("td", "raw-vendor", row.raw_vendor),
    el("td", "vendor", row.vendor || "—"),
    el(
      "td",
      "category",
      row.category ? el("span", row.category === refund_category ? "pill is-refund" : "pill", row.category) : "—",
    ),
    el(
      "td",
      "tag-list",
      el("div", "tags", ...(row.tags.length > 0 ? row.tags.map((tag) => el("span", "tag", tag)) : ["—"])),
    ),
    el(
      "td",
      `amount ${row.amount < 0 ? "is-refund" : "is-expense"}`,
      formatAmount(row.amount, row.currency, base_currency),
    ),
    el("td", "status", statusBadge(row, excluded)),
    actions,
  );

  // Browsers may drop table semantics when the rows are laid out as cards.
  line.setAttribute("role", "row");
  for (const cell of line.cells) cell.setAttribute("role", "cell");
  return line;
}

function statusBadge(row: PreviewTransaction, excluded: boolean): HTMLElement {
  if (excluded) return el("span", "status-badge is-exclude", "Excluded");
  if (state.preview!.created_rows.includes(row.row_index)) return el("span", "status-badge is-skip", "Saved");
  if (row.status === "skip") return el("span", "status-badge is-skip", "Skip");
  if (row.status === "ignore") return el("span", "status-badge is-ignore", "Ignore");

  const refund = row.category === state.preview!.refund_category;
  const label = refund ? "Create refund" : row.kind === "income" ? "Create income" : "Create";
  return el("span", "status-badge is-create", label);
}

/* Import */

async function approveImport(): Promise<void> {
  const { preview } = state;
  if (!preview) return;

  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    $("import-slow").hidden = true;
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => ($("import-slow").hidden = false), SLOW_AFTER_MS);
  };

  showView("importing");
  $("import-spinner").hidden = false;
  $("importing-title").textContent = "Importing to Toshl";
  $("import-status").textContent = "Validating transactions";
  $("import-error").hidden = true;
  $("import-error-actions").hidden = true;
  importProgress.hidden = false;
  importProgress.removeAttribute("value");
  heard();

  const { skipped: duplicates } = displayStats(preview);

  try {
    let summary: ImportSummary;

    // One request covers up to 90 seconds of work. The server says when there
    // is more to do.
    do {
      summary = await api<ImportSummary>("/api/import", {
        method: "POST",
        body: {
          session_id: preview.session_id,
          excluded_rows: [...state.excludedRows],
          fingerprint: preview.fingerprint,
        },
        onProgress: (progress) => {
          heard();
          if (progress.type === "step") {
            $("import-status").textContent = progress.message;
            return;
          }
          importProgress.max = Math.max(progress.total, 1);
          importProgress.value = progress.created;
          $("import-status").textContent = `${progress.created} of ${progress.total} created` +
            (duplicates > 0 ? ` · ${plural(duplicates, "duplicate")} skipped` : "");
        },
      });
    } while (!summary.done);

    showSummary(summary);
  } catch (error) {
    if (!tookOver(error)) showImportError(error);
  } finally {
    clearTimeout(slowTimer);
    $("import-slow").hidden = true;
  }
}

function showImportError(error: unknown): void {
  const lost = error instanceof ApiError && error.code === "connection_lost";
  const hint = lost
    ? " Some entries may already be saved. Retry checks Toshl first, so nothing is created twice."
    : "";

  $("import-spinner").hidden = true;
  importProgress.hidden = true;
  $("importing-title").textContent = "The import did not finish";
  $("import-status").textContent = "";
  setMessage($("import-error"), `${errorText(error)}${hint}`);
  $("import-retry").hidden = error instanceof ApiError && NEEDS_REVIEW.includes(error.code);
  $("import-error-actions").hidden = false;
}

function showSummary(summary: ImportSummary): void {
  $("stat-created").textContent = String(summary.created);
  $("stat-skipped").textContent = String(summary.skipped);
  $("stat-ignored").textContent = String(summary.ignored);
  $("stat-excluded").textContent = String(summary.excluded);
  $("success-sub").textContent = `${plural(summary.created, "transaction was", "transactions were")} written to Toshl.`;
  state.preview = null;
  state.excludedRows.clear();
  showView("success");
}

async function startOver(): Promise<void> {
  clearFiles();
  await start();
}

/* Wiring */

$("login-form").addEventListener("submit", (event) => submitLogin(event as SubmitEvent));
$("loading-retry").addEventListener("click", start);
$("settings-btn").addEventListener("click", openSettings);
$("settings-back").addEventListener("click", () => {
  showView(state.settingsFromReview && state.preview ? "preview" : "upload");
});
$("sign-out-btn").addEventListener("click", async () => {
  await signOut();
  location.reload();
});
setUpSettings(async () => {
  showToast("Settings saved.");
  state.preview = null;
  await start();
}, tookOver);

dropzone.addEventListener("click", (event) => {
  if (event.target !== fileInput) fileInput.click();
});
dropzone.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  fileInput.click();
});
for (const name of ["dragenter", "dragover"]) {
  dropzone.addEventListener(name, (event) => {
    event.preventDefault();
    dropzone.classList.add("is-dragging");
  });
}
dropzone.addEventListener("dragleave", (event) => {
  if (!dropzone.contains(event.relatedTarget as Node | null)) dropzone.classList.remove("is-dragging");
});
dropzone.addEventListener("drop", (event) => {
  dropzone.classList.remove("is-dragging");
  addFiles(event.dataTransfer?.files ?? []);
});
// A file dropped beside the target must not replace the page.
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());

fileInput.addEventListener("change", () => addFiles(fileInput.files ?? []));
$("clear-btn").addEventListener("click", clearFiles);
parseBtn.addEventListener("click", submitPreview);
$("resume-btn").addEventListener("click", resumeImport);
$("back-btn").addEventListener("click", () => showView("upload"));
$("cancel-btn").addEventListener("click", () => showView("upload"));
filterInput.addEventListener("input", renderTransactions);
cutDateInput.addEventListener("change", () => changeCutDate(cutDateInput.value || null));
cutDateClear.addEventListener("click", () => changeCutDate(null));
$("refresh-btn").addEventListener("click", () => refreshPreview({ reload: true }));
bulkSaveBtn.addEventListener("click", saveAllDrafts);
approveBtn.addEventListener("click", approveImport);
$("import-retry").addEventListener("click", approveImport);
$("import-back").addEventListener("click", async () => {
  showView("preview");
  await refreshPreview({ reload: true });
});
$("again-btn").addEventListener("click", startOver);
$("modal-close").addEventListener("click", closeMappingModal);
mappingModal.querySelector("[data-close-modal]")!.addEventListener("click", closeMappingModal);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !mappingModal.hidden) closeMappingModal();
});

renderFiles();
start();
