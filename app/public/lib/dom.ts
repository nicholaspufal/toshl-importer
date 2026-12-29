export function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

type Child = Node | string;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

export function button(
  label: string,
  className: string,
  onClick: () => void,
  ariaLabel?: string,
): HTMLButtonElement {
  const element = el("button", className, label);
  element.type = "button";
  if (ariaLabel) element.setAttribute("aria-label", ariaLabel);
  element.addEventListener("click", onClick);
  return element;
}

export function textInput(
  value = "",
  { readOnly = false, placeholder = "" }: { readOnly?: boolean; placeholder?: string } = {},
): HTMLInputElement {
  const input = el("input", "text-input");
  input.type = "text";
  input.value = value;
  input.readOnly = readOnly;
  input.placeholder = placeholder;
  return input;
}

export function field(label: string, control: HTMLElement): HTMLLabelElement {
  return el("label", "form-field", el("span", "field-label", label), control);
}

// Shows a message, or hides the element when there is none.
export function setMessage(element: HTMLElement, message: string): void {
  element.textContent = message;
  element.hidden = !message;
}

// A status line with a small spinner while something is running.
export function setBusy(element: HTMLElement, message: string, busy: boolean): void {
  element.textContent = message;
  element.classList.add("progress-line");
  element.classList.toggle("is-busy", busy);
}

export function plural(count: number, singular: string, many = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : many}`;
}
