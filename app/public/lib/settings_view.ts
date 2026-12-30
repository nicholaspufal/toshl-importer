import { api, type Settings } from "./api.ts";
import { $, button, el, field, setMessage, textInput } from "./dom.ts";

type SavedSettings = Settings & { token_configured: boolean };

const token = $<HTMLInputElement>("settings-token");
const account = $<HTMLInputElement>("settings-account");
const currency = $<HTMLInputElement>("settings-currency");
const refund = $<HTMLInputElement>("settings-refund");
const salary = $<HTMLInputElement>("settings-salary");
const ownerList = $("owner-list");
const error = $("settings-error");
const save = $<HTMLButtonElement>("settings-save");

let readOwners: (() => Settings["owners"][number])[] = [];

// `handled` returns true for an error it has already dealt with.
export function setUpSettings(onSaved: () => void, handled: (error: unknown) => boolean): void {
  $("add-owner").addEventListener("click", () => addOwner({ name: "", accounts: [], income_tag: "" }));

  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    setMessage(error, "");
    save.disabled = true;
    save.textContent = "Saving...";

    try {
      show(
        await api<SavedSettings>("/api/settings", {
          method: "PUT",
          body: {
            toshl_api_token: token.value.trim(),
            toshl_account_id: account.value,
            base_currency: currency.value,
            refund_category: refund.value,
            salary_minimum: salary.value || 0,
            owners: readOwners.map((read) => read()),
          },
        }),
      );
      onSaved();
    } catch (failure) {
      if (!handled(failure)) setMessage(error, (failure as Error).message);
    } finally {
      save.disabled = false;
      save.textContent = "Save settings";
    }
  });
}

export async function loadSettings(missing: string[]): Promise<void> {
  setMessage(error, "");
  $("settings-sub").textContent = missing.length > 0
    ? `Fill in your ${missing.join(", ")} to start importing.`
    : "Used for every import.";
  show(await api<SavedSettings>("/api/settings"));
}

function show(settings: SavedSettings): void {
  token.value = "";
  token.placeholder = settings.token_configured ? "Saved" : "";
  $("settings-token-hint").textContent = settings.token_configured
    ? "Stored encrypted. Leave empty to keep it."
    : "Create one in Toshl under Settings, Developer.";
  account.value = settings.toshl_account_id;
  currency.value = settings.base_currency;
  refund.value = settings.refund_category;
  salary.value = String(settings.salary_minimum);

  readOwners = [];
  ownerList.replaceChildren();
  settings.owners.forEach(addOwner);
}

function addOwner(owner: Settings["owners"][number]): void {
  const name = textInput(owner.name);
  const accounts = textInput(owner.accounts.join(", "), { placeholder: "Separate with commas" });
  const tag = textInput(owner.income_tag, { placeholder: "Same as name" });
  const read = () => ({
    name: name.value,
    accounts: accounts.value.split(",").map((value) => value.trim()).filter(Boolean),
    income_tag: tag.value,
  });
  const row = el(
    "div",
    "owner-row",
    field("Name", name),
    field("Bank account IDs", accounts),
    field("Income tag", tag),
    button("Remove", "ghost", () => {
      row.remove();
      readOwners = readOwners.filter((entry) => entry !== read);
    }, `Remove owner ${owner.name}`.trim()),
  );

  readOwners.push(read);
  ownerList.append(row);
}
