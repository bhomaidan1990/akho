// Model selection for the engine/shell verification suites.
//
// Rules (2026-12-15 verification failure: the harness auto-picked
// muse-glimmer, a slow chat model, and the suites timed out):
// - An explicit pin (TEST_CHAT_MODEL / TEST_EMBED_MODEL) is honoured
//   exactly, resolving a bare name like "lfm3-vl" to the installed
//   "lfm3-vl:latest". A pin that matches nothing installed is an error
//   to surface, never a reason to silently auto-pick another model.
// - Without a pin, the only auto-picked chat model is lfm3-vl.
//   muse-glimmer (and every other chat model) is never auto-picked.
// - With no pin and no lfm3-vl, chat falls back to the deterministic
//   mock provider instead of whatever Ollama happens to list first.

const PREFERRED_CHAT = "lfm3-vl";

function resolvePin(pin, models) {
  if (models.includes(pin)) {
    return pin;
  }
  // Bare pin without a tag: "lfm3-vl" -> "lfm3-vl:latest".
  return models.find((name) => name.startsWith(`${pin}:`));
}

export function selectChatModel({ pin, models }) {
  if (pin) {
    const model = resolvePin(pin, models);
    return model
      ? { model, source: "pin" }
      : {
          model: undefined,
          source: "pin-missing",
          reason:
            `TEST_CHAT_MODEL=${pin} is not installed on the Ollama host ` +
            `(models: ${models.join(", ") || "none reachable"}); ` +
            `refusing to auto-pick a different chat model`,
        };
  }
  const preferred = models.find(
    (name) =>
      name.toLowerCase().includes(PREFERRED_CHAT) &&
      !name.toLowerCase().includes("embed"),
  );
  return preferred
    ? { model: preferred, source: "preferred" }
    : { model: undefined, source: "mock" };
}

export function selectEmbedModel({ pin, models }) {
  if (pin) {
    const model = resolvePin(pin, models);
    return model
      ? { model, source: "pin" }
      : {
          model: undefined,
          source: "pin-missing",
          reason:
            `TEST_EMBED_MODEL=${pin} is not installed on the Ollama host ` +
            `(models: ${models.join(", ") || "none reachable"}); ` +
            `refusing to auto-pick a different embedding model`,
        };
  }
  const model = models.find((name) =>
    name.toLowerCase().includes("embed"),
  );
  return model
    ? { model, source: "preferred" }
    : { model: undefined, source: "none" };
}
