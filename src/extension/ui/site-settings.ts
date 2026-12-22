import { DEFAULT_LOCKED_SITES, parseSites, readPolicy, type SitePolicy } from "../../shared/sites";
import { ACCESS_KEY } from "../site-guard";
import { createSetting, errorText } from "./common";

export function bindSiteSettings(): void {
  const form = document.getElementById("sites-form") as HTMLFormElement;
  const locked = document.getElementById("locked-sites") as HTMLTextAreaElement;
  const allowed = document.getElementById("allowed-sites") as HTMLTextAreaElement;
  const allowedField = document.getElementById("allowed-field") as HTMLElement;
  const choices = document.getElementById("allowed-choices") as HTMLFieldSetElement;
  const save = document.getElementById("sites-save") as HTMLButtonElement;
  const restore = document.getElementById("sites-restore") as HTMLButtonElement;
  const setting = createSetting({ message: document.getElementById("sites-message") as HTMLElement, button: save, timeoutText: "" });
  const only = () => choices.querySelector<HTMLInputElement>("input[value=only]")!;

  const setError = (field: HTMLTextAreaElement, text: string) => {
    const error = document.getElementById(`${field.id}-error`) as HTMLElement;
    error.textContent = text;
    error.title = text;
    if (text) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
    const help = field === locked ? "locked-help" : "";
    field.setAttribute("aria-describedby", [help, text ? error.id : ""].filter(Boolean).join(" "));
    form.querySelector(`label[for="${field.id}"]`)?.classList.toggle("invalid", Boolean(text));
  };

  const show = (policy: SitePolicy) => {
    locked.value = policy.locked.join("\n");
    allowed.value = (policy.allowed ?? []).join("\n");
    only().checked = policy.allowed !== null;
    choices.querySelector<HTMLInputElement>("input[value=any]")!.checked = policy.allowed === null;
    allowedField.hidden = policy.allowed === null;
  };

  const load = async () => {
    try {
      const stored = await chrome.storage.local.get(ACCESS_KEY);
      show(readPolicy(stored[ACCESS_KEY]));
      for (const control of [locked, choices, save, restore]) control.disabled = false;
    } catch (error) {
      setting.error(`${errorText("Could not read site access", error)}. Reload this page to try again.`);
    }
  };

  const badEntries = (invalid: string[]) => (invalid.length ? `${invalid[0]} is not a site. Use a name such as example.com.` : "");

  choices.addEventListener("change", () => {
    allowedField.hidden = !only().checked;
    if (only().checked) allowed.focus();
  });
  restore.addEventListener("click", () => {
    locked.value = Array.from(new Set([...DEFAULT_LOCKED_SITES, ...parseSites(locked.value).sites])).join("\n");
    setError(locked, "");
    setting.ok("Suggested sites added. Choose Save to keep them.");
  });
  for (const field of [locked, allowed]) field.addEventListener("input", () => setError(field, ""));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (setting.busy()) return;
    const lockedSites = parseSites(locked.value);
    const allowedSites = parseSites(allowed.value);
    setError(locked, badEntries(lockedSites.invalid));
    setError(allowed, !only().checked ? "" : badEntries(allowedSites.invalid) || (allowedSites.sites.length ? "" : "Add at least one site, such as localhost."));
    const invalid = form.querySelector<HTMLTextAreaElement>("textarea[aria-invalid=true]");
    if (invalid) {
      invalid.focus();
      return;
    }
    setting.saving();
    try {
      const policy: SitePolicy = { locked: lockedSites.sites, allowed: only().checked ? allowedSites.sites : null };
      await chrome.storage.local.set({ [ACCESS_KEY]: policy });
      show(policy);
      setting.ok("Saved. It applies now, including to scripts already running.");
    } catch (error) {
      setting.error(errorText("Could not save", error));
    }
  });

  void load();
}
