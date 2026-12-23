import { GRANT_MS, hostOf, lockedSite, readGrants, readPolicy, type SiteGrants } from "../../shared/sites";
import { ACCESS_KEY, GRANTS_KEY, REQUEST_KEY } from "../site-guard";
import { errorText, escapeHtml } from "./common";

const REQUEST_SHOWN_MS = 10 * 60 * 1000;

async function readGrantsNow(): Promise<SiteGrants> {
  const { [GRANTS_KEY]: stored } = await chrome.storage.session.get(GRANTS_KEY);
  const now = Date.now();
  return Object.fromEntries(Object.entries(readGrants(stored)).filter(([, until]) => until > now));
}

export function bindSites(): void {
  const section = document.getElementById("sites") as HTMLElement;
  const rows = document.getElementById("site-rows") as HTMLElement;
  const message = document.getElementById("sites-message") as HTMLElement;

  const render = async (): Promise<void> => {
    try {
      const [{ [ACCESS_KEY]: access }, { [REQUEST_KEY]: request }, grants, [active]] = await Promise.all([
        chrome.storage.local.get(ACCESS_KEY),
        chrome.storage.session.get(REQUEST_KEY),
        readGrantsNow(),
        chrome.tabs.query({ active: true, currentWindow: true }),
      ]);
      const policy = readPolicy(access);
      const now = Date.now();
      const asked = request as { site?: string; at?: number } | undefined;
      const locked = new Map<string, string>();
      const activeHost = hostOf(active?.url ?? "");
      const activeSite = activeHost ? lockedSite(activeHost, policy, grants, now) : null;
      if (activeSite) locked.set(activeSite, "Locked. Scripts cannot use it.");
      if (asked?.site && policy.locked.includes(asked.site) && !grants[asked.site] && now - (asked.at ?? 0) < REQUEST_SHOWN_MS) locked.set(asked.site, "Locked. A script tried to use it.");
      const open = Object.entries(grants).filter(([site]) => policy.locked.includes(site));
      section.hidden = locked.size === 0 && open.length === 0;
      rows.innerHTML = [
        ...Array.from(locked, ([site, note]) => `<div class="site-row"><span><strong>${escapeHtml(site)}</strong><span>${note}</span></span><button class="button primary" type="button" data-allow="${escapeHtml(site)}" aria-label="Allow ${escapeHtml(site)} for 1 hour">Allow for 1 hour</button></div>`),
        ...open.map(([site, until]) => `<div class="site-row"><span><strong>${escapeHtml(site)}</strong><span>Open to scripts for ${Math.max(1, Math.ceil((until - now) / 60000))} more min</span></span><button class="button" type="button" data-lock="${escapeHtml(site)}" aria-label="Lock ${escapeHtml(site)} now">Lock now</button></div>`),
      ].join("");
    } catch (error) {
      section.hidden = false;
      message.textContent = errorText("Could not read site access", error);
    }
  };

  rows.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    const button = (event.target as HTMLElement).closest("button");
    const site = button?.dataset.allow ?? button?.dataset.lock;
    if (!button || !site) return;
    button.disabled = true;
    message.textContent = "";
    try {
      const grants = await readGrantsNow();
      if (button.dataset.allow) grants[site] = Date.now() + GRANT_MS;
      else delete grants[site];
      await chrome.storage.session.set({ [GRANTS_KEY]: grants });
      await render();
    } catch (error) {
      button.disabled = false;
      message.textContent = errorText("Could not change site access", error);
    }
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes[ACCESS_KEY] || changes[GRANTS_KEY] || changes[REQUEST_KEY]) void render();
  });
  setInterval(() => void render(), 30000);
  void chrome.action?.setBadgeText({ text: "" }).catch(() => undefined);
  void render();
}
