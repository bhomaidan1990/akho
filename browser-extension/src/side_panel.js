async function refresh() {
  const response = await chrome.runtime.sendMessage({ type: "ui:get-state" });
  if (!response?.ok) return;
  const state = response.result;
  document.getElementById("status").textContent = state.stopped
    ? "Stopped"
    : "Connected";
  const list = document.getElementById("activity");
  list.replaceChildren();
  for (const entry of state.activity ?? []) {
    const item = document.createElement("li");
    item.textContent = `${new Date(entry.at).toLocaleTimeString()} · ${entry.message}`;
    list.append(item);
  }
}
document.getElementById("stop").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "ui:stop" });
  await refresh();
});
chrome.runtime.onMessage.addListener(() => void refresh());
void refresh();
