import { checkNativeHost, NATIVE_KEY } from "../native-link";
import { createSetting, errorText } from "./common";

export function bindNativeSetting(): void {
  const choices = document.getElementById("native-choices") as HTMLFieldSetElement;
  const input = choices.querySelector<HTMLInputElement>("input[name=native]")!;
  const setting = createSetting({ message: document.getElementById("native-message") as HTMLElement, timeoutText: "" });

  const show = (on: boolean) => {
    input.checked = on;
    choices.disabled = false;
  };
  const load = async () => {
    try {
      const stored = await chrome.storage.local.get(NATIVE_KEY);
      show(stored[NATIVE_KEY] === true);
    } catch (error) {
      setting.error(`${errorText("Could not read this setting", error)}. Reload this page to try again.`);
    }
  };

  input.addEventListener("change", async () => {
    const on = input.checked;
    try {
      if (on) {
        const granted = await chrome.permissions.request({ permissions: ["nativeMessaging"] });
        if (!granted) {
          show(false);
          setting.error("Not turned on, because the browser was not allowed to talk to apart's helper.");
          return;
        }
        choices.disabled = true;
        setting.saving("Checking apart's helper…");
        const problem = await checkNativeHost();
        if (problem) {
          show(false);
          setting.error(`Not turned on. ${problem}`);
          return;
        }
      }
      await chrome.storage.local.set({ [NATIVE_KEY]: on });
      show(on);
      setting.ok(on ? "Saved. This browser now reaches apart only through its helper." : "Saved. This browser reaches apart through the port again.");
    } catch (error) {
      show(!on);
      setting.error(errorText("Could not save", error));
    }
  });

  void load();
}
