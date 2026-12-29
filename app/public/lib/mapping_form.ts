import { button, el, field, setMessage, textInput } from "./dom.ts";

export interface MappingValues {
  vendor: string;
  category: string;
  tags: string[];
  match: string;
}

interface MappingFormOptions extends MappingValues {
  categories: string[];
  // Without this, an empty tag list falls back to the vendor name.
  requireTags?: boolean;
  submitLabel: string;
  error?: string;
  onSubmit: (values: MappingValues) => void | Promise<void>;
  onCancel?: () => void;
}

export function buildMappingForm(options: MappingFormOptions): HTMLFormElement {
  const { submitLabel, requireTags = false, onSubmit, onCancel } = options;
  const vendor = textInput(options.vendor, { placeholder: "Canonical vendor name" });
  const category = categorySelect(options.category, options.categories);
  const tags = createTagEditor(options.tags);
  const match = textInput(options.match, { readOnly: true });
  const error = el("p", "form-error");
  error.setAttribute("role", "alert");
  setMessage(error, options.error ?? "");

  const save = el("button", "primary", submitLabel);
  save.type = "submit";

  const form = el(
    "form",
    "mapping-form",
    el(
      "div",
      "form-grid",
      field("Canonical vendor", vendor),
      field("Category", category),
      field("Tags", tags.element),
      field("Match pattern", match),
    ),
    error,
    el("div", "mapping-actions", ...(onCancel ? [button("Cancel", "secondary", onCancel)] : []), save),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = {
      vendor: vendor.value.trim(),
      category: category.value,
      tags: tags.read(),
      match: match.value,
    };

    if (!values.vendor) {
      setMessage(error, "Canonical vendor is required.");
      vendor.focus();
      return;
    }

    if (values.tags.length === 0) {
      if (requireTags) return setMessage(error, "Add at least one tag.");
      values.tags.push(values.vendor);
    }

    setMessage(error, "");
    save.disabled = true;
    save.textContent = "Saving...";

    try {
      await onSubmit(values);
    } catch (failure) {
      setMessage(error, (failure as Error).message);
    } finally {
      save.disabled = false;
      save.textContent = submitLabel;
    }
  });

  return form;
}

function categorySelect(value: string, categories: string[]): HTMLSelectElement {
  const select = el("select", "select-input");
  const names = !value || categories.includes(value) ? categories : [...categories, value];

  names.forEach((name) => select.append(new Option(name, name, false, name === value)));
  return select;
}

function createTagEditor(initialTags: string[]) {
  const tags = [...initialTags];
  const chips = el("div", "tag-editor-chips");
  const input = el("input", "tag-entry");
  input.type = "text";
  input.placeholder = "Add tag and press Enter";
  input.setAttribute("list", "tag-suggestions");

  const render = () => {
    chips.replaceChildren(
      ...tags.map((tag, index) =>
        el(
          "span",
          "tag-chip",
          tag,
          button("×", "tag-chip-remove", () => {
            tags.splice(index, 1);
            render();
            input.focus();
          }, `Remove tag ${tag}`),
        )
      ),
      input,
    );
  };

  const add = () => {
    const tag = input.value.trim();
    input.value = "";
    if (tag && !tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    render();
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      add();
      input.focus();
    } else if (event.key === "Backspace" && input.value === "" && tags.length > 0) {
      tags.pop();
      render();
      input.focus();
    }
  });
  render();

  return {
    element: el("div", "tag-editor", chips),
    // Includes a tag that was typed but not yet confirmed with Enter.
    read: () => {
      if (input.value.trim()) add();
      return [...tags];
    },
  };
}
