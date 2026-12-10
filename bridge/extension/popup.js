const el = (id) => document.getElementById(id);
let disabled = false;

function show(s) {
  disabled = s.disabled;
  el("status").textContent = s.disabled ? "Disconnected by you"
    : s.connected ? `Connected${s.isDefault ? " (default)" : ""}`
    : "Not connected: start your agent app";
  if (document.activeElement !== el("name")) el("name").value = s.name ?? "";
  el("name").disabled = !s.connected;
  el("toggle").textContent = s.disabled ? "Connect" : "Disconnect";
  el("error").textContent = s.error ?? "";
}

const ask = (message) => chrome.runtime.sendMessage(message).then(show);

el("rename").addEventListener("submit", (e) => {
  e.preventDefault();
  el("name").blur();
  ask({ type: "rename", name: el("name").value });
});
el("toggle").addEventListener("click", () => ask({ type: disabled ? "connect" : "disconnect" }));
ask({ type: "status" });
// A browser may dial in (or drop) while the popup is open.
setInterval(() => ask({ type: "status" }), 1000);
