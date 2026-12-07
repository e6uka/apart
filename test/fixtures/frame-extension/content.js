if (location.pathname === "/login" || location.pathname === "/login-stay") {
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("menu.html");
  frame.dataset.fakeManager = "1";
  document.body.append(frame);
  if (location.pathname === "/login") setTimeout(() => frame.remove(), 1500);
}
