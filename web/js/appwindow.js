// The program window: when the cash desk is installed as an Edge app, the title bar merges with the top bar.
let deferred = null; // the browser's "install app" offer, when it makes one
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; });

/** True when the window controls (minimise / close) sit inside our own top bar. */
export const isMerged = () => { try { return matchMedia("(display-mode: window-controls-overlay)").matches; } catch { return false; } };

/** Offers the installation. Resolves "accepted" | "dismissed" | "manual" (no offer: the user installs from an ordinary Edge window). */
export async function install() {
  if (!deferred) return "manual";
  const d = deferred;
  deferred = null;
  d.prompt();
  const r = await d.userChoice.catch(() => ({ outcome: "dismissed" }));
  return r.outcome;
}
