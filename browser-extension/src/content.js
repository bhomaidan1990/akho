import {
  isHighImpactControl,
  isSensitiveTextContext,
  isSupportedPageLocale,
} from "./policy.js";

const MAX_NODES = 500;
const MAX_ROOTS = 16;
const MAX_FRAME_DEPTH = 4;
const MAX_TEXT = 24 * 1024;
const MAX_PAGE_BYTES = 16 * 1024;
const MAX_PAGE_TEXT = 10_000;
const RESERVED_TEXT_BYTES = 5 * 1024;
const MAX_PAGE_ELEMENTS = 80;
const MAX_LABEL = 160;
const CURSOR_TTL_MS = 60_000;
const HANDLE_TTL_MS = 120_000;
const SAFE_SELECTOR =
  /^(#[a-zA-Z_][\w-]{0,80}|\.[a-zA-Z_][\w-]{0,80}|[a-zA-Z][a-zA-Z0-9-]{0,40}|\[name="[a-zA-Z0-9_-]{1,80}"\]|\[data-testid="[a-zA-Z0-9_-]{1,80}"\])$/;

const documentToken = crypto.randomUUID();
const documentTokens = new WeakMap([[document, documentToken]]);
const observedRoots = new WeakSet();
const observedFrames = new WeakSet();
const frameOwners = new WeakMap();
const elementHandles = new Map();
const formHandles = new Map();
let unreadPage;
let domRevision = 0;

const observer = new MutationObserver(() => {
  domRevision += 1;
});

function observeRoot(root) {
  if (observedRoots.has(root)) return;
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  observedRoots.add(root);
}

function collectDocumentRoots() {
  const roots = [];
  const visited = new WeakSet();

  function visit(root, depth) {
    if (!root || roots.length >= MAX_ROOTS || visited.has(root)) return;
    visited.add(root);
    roots.push(root);
    const ownerDocument = root.nodeType === 9 ? root : root.ownerDocument;
    if (!ownerDocument) return;
    const walker = ownerDocument.createTreeWalker(
      root,
      NodeFilter.SHOW_ELEMENT,
    );
    let scanned = 0;
    while (
      walker.nextNode() &&
      scanned < MAX_NODES &&
      roots.length < MAX_ROOTS
    ) {
      scanned += 1;
      const element = walker.currentNode;
      if (element.shadowRoot) visit(element.shadowRoot, depth);
      if (element.tagName !== "IFRAME" || depth >= MAX_FRAME_DEPTH) continue;
      if (!observedFrames.has(element)) {
        observedFrames.add(element);
        element.addEventListener("load", () => {
          domRevision += 1;
          refreshObservedRoots();
        });
      }
      try {
        const frameDocument = element.contentDocument;
        // srcdoc and about:blank frames inherit the embedding origin, but
        // Chrome serializes their location.origin as "null". Their document
        // is only reachable when it is same-origin with this document:
        // cross-origin frames expose a null contentDocument. A sandboxed
        // frame without allow-same-origin is opaque even for srcdoc, so it
        // stays excluded regardless of document reachability.
        const sandboxedOpaque =
          element.hasAttribute("sandbox") &&
          !element.sandbox.contains("allow-same-origin");
        const inheritedOrigin =
          !sandboxedOpaque &&
          frameDocument &&
          frameDocument.location.origin === "null" &&
          (frameDocument.location.href === "about:srcdoc" ||
            frameDocument.location.href === "about:blank");
        if (
          frameDocument &&
          (inheritedOrigin ||
            frameDocument.location.origin === document.location.origin)
        ) {
          frameOwners.set(frameDocument, element);
          visit(frameDocument, depth + 1);
        }
      } catch {
        // Cross-origin and sandboxed frames are intentionally excluded.
      }
    }
  }

  visit(document, 0);
  return roots;
}

function refreshObservedRoots() {
  for (const root of collectDocumentRoots()) observeRoot(root);
}

function getDeepActiveElement() {
  let active = document.activeElement;
  for (let depth = 0; active && depth < 16; depth += 1) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    if (active.tagName === "IFRAME") {
      try {
        const frameActive = active.contentDocument?.activeElement;
        if (frameActive && frameActive !== active) {
          active = frameActive;
          continue;
        }
      } catch {
        // Cross-origin frames keep the iframe element as the active target.
      }
    }
    break;
  }
  return active;
}

function flushPendingMutations() {
  const records = observer.takeRecords();
  if (records.length) domRevision += 1;
}

function tokenForDocument(ownerDocument) {
  let token = documentTokens.get(ownerDocument);
  if (!token) {
    token = crypto.randomUUID();
    documentTokens.set(ownerDocument, token);
  }
  return token;
}

function isCurrentDocument(ownerDocument) {
  if (ownerDocument === document) return true;
  const frame = frameOwners.get(ownerDocument);
  if (!frame || !frame.isConnected) return false;
  try {
    return (
      frame.contentDocument === ownerDocument &&
      isCurrentDocument(frame.ownerDocument)
    );
  } catch {
    return false;
  }
}

function closestAcrossShadow(element, selector) {
  let current = element;
  while (current) {
    const match = current.closest?.(selector);
    if (match) return match;
    const root = current.getRootNode?.();
    current = root?.host ?? null;
  }
  return null;
}

function hasHiddenAncestor(element) {
  let current = element;
  while (current) {
    const view = current.ownerDocument?.defaultView;
    const style = view?.getComputedStyle(current);
    if (
      style &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0" ||
        current.getAttribute("aria-hidden") === "true")
    ) {
      return true;
    }
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const root = current.getRootNode();
      current = root?.host ?? null;
    }
  }
  if (element.ownerDocument !== document) {
    const frame = frameOwners.get(element.ownerDocument);
    return !frame || hasHiddenAncestor(frame);
  }
  return false;
}

refreshObservedRoots();

function isVisible(element) {
  if (
    element?.nodeType !== 1 ||
    !element.isConnected ||
    !isCurrentDocument(element.ownerDocument) ||
    hasHiddenAncestor(element)
  ) {
    return false;
  }
  return (
    !!element.ownerDocument?.defaultView && element.getClientRects().length > 0
  );
}

function cleanLabel(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function isButtonInput(element) {
  return (
    element.tagName === "INPUT" &&
    ["button", "submit", "reset"].includes(element.type)
  );
}

function accessibleLabel(element) {
  return accessibleName(element).slice(0, MAX_LABEL);
}

function accessibleName(element) {
  const aria = element.getAttribute("aria-label");
  if (aria) return cleanLabel(aria);
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const root = element.getRootNode();
    const lookup =
      typeof root.getElementById === "function"
        ? root.getElementById.bind(root)
        : element.ownerDocument.getElementById.bind(element.ownerDocument);
    const text = labelledBy
      .split(/\s+/)
      .map((id) => lookup(id)?.textContent ?? "")
      .join(" ");
    if (cleanLabel(text)) return cleanLabel(text);
  }
  if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
    const labels = element.labels
      ? [...element.labels].map((label) => label.textContent ?? "").join(" ")
      : "";
    return cleanLabel(
      labels ||
        (isButtonInput(element) && element.value) ||
        element.getAttribute("placeholder") ||
        element.getAttribute("title"),
    );
  }
  const title = element.getAttribute("title");
  const text = element.textContent ?? "";
  const alt = [...element.querySelectorAll("img[alt], input[alt]")]
    .map((image) => image.getAttribute("alt") ?? "")
    .join(" ");
  return cleanLabel(aria || text || alt || title);
}

function describeRole(element) {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit.slice(0, 64);
  if (element.tagName === "BUTTON") return "button";
  if (element.tagName === "A") return "link";
  if (element.tagName === "INPUT") {
    if (element.type === "checkbox") return "checkbox";
    if (element.type === "radio") return "radio";
    return "textbox";
  }
  if (element.tagName === "TEXTAREA") return "textbox";
  if (element.tagName === "SELECT") return "combobox";
  return element.tagName.toLowerCase();
}

const formElements = Object.getOwnPropertyDescriptor(
  HTMLFormElement.prototype,
  "elements",
).get;

function formControls(form) {
  const images = [
    ...form.getRootNode().querySelectorAll('input[type="image"]'),
  ].filter((image) => image.form === form);
  return [...formElements.call(form), ...images];
}

function formActionOrigin(form) {
  try {
    const url = new URL(
      form.getAttribute("action") || form.ownerDocument.location.href,
      form.baseURI,
    );
    return ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

function linkDestination(element) {
  const link = closestAcrossShadow(element, "a[href]");
  if (!link) return undefined;
  try {
    const url = new URL(link.getAttribute("href"), link.baseURI);
    return ["http:", "https:"].includes(url.protocol)
      ? url.origin
      : url.protocol.slice(0, 64);
  } catch {
    return "invalid:";
  }
}

function structuralDescription(element) {
  const form = element.tagName === "FORM" ? element : element.form;
  return [
    accessibleName(element),
    cleanLabel(element.textContent),
    isButtonInput(element) ? element.value : undefined,
    element.getAttribute("name"),
    element.getAttribute("id"),
    element.getAttribute("autocomplete"),
    element.getAttribute("type"),
    element.getAttribute("href"),
    element.getAttribute("download"),
    form?.getAttribute("action"),
    form?.getAttribute("method"),
    form?.getAttribute("autocomplete"),
    element.getRootNode()?.host?.getAttribute("aria-label"),
    element.getRootNode()?.host?.getAttribute("id"),
    element.getRootNode()?.host?.getAttribute("class"),
    element.getRootNode()?.host?.getAttribute("data-testid"),
  ]
    .filter(Boolean)
    .join(" ");
}

function isSensitiveElement(element) {
  if (element.tagName === "INPUT") {
    const type = element.type.toLowerCase();
    if (["password", "hidden", "file", "image"].includes(type)) return true;
    if (["text", "email", "search", "tel", "url", "number"].includes(type)) {
      // Numeric and telephone fields lack a safe semantic contract; fail closed.
      if (type === "number" || type === "tel") return true;
    }
  }
  if (element.tagName === "TEXTAREA" || element.tagName === "SELECT") {
    // These are eligible only after structural label classification.
  } else if (
    element.tagName !== "BUTTON" &&
    element.tagName !== "A" &&
    element.tagName !== "INPUT"
  ) {
    return true;
  }
  const form = element.form;
  if (
    form &&
    formControls(form).some((control) =>
      ["password", "file", "hidden"].includes(control.type),
    )
  ) {
    return true;
  }
  return (
    isSensitiveTextContext(structuralDescription(element)) ||
    hasSensitiveTextContext(element)
  );
}

function isHighImpactElement(element) {
  const ownerDocument = element.ownerDocument;
  const form = element.tagName === "FORM" ? element : element.form;
  const type =
    element.tagName === "INPUT"
      ? element.type.toLowerCase()
      : element.tagName === "BUTTON" && form
        ? element.type.toLowerCase()
        : undefined;
  return isHighImpactControl({
    pageLanguage: ownerDocument.documentElement.lang,
    description: structuralDescription(element),
    type,
    hasDownloadAttribute:
      element.tagName === "A" && element.hasAttribute("download"),
    formMethod: form
      ? (form.getAttribute("method") || "get").toLowerCase()
      : undefined,
    formActionOrigin: form ? formActionOrigin(form) : undefined,
    pageOrigin: ownerDocument.location.origin,
  });
}

function isCandidate(element) {
  return element.matches(
    'button,a[href],[role="button"],[role="link"],input,textarea,select,[role="checkbox"],[role="radio"]',
  );
}

function collectElementCatalog(roots) {
  elementHandles.clear();
  const result = [];
  let scanned = 0;
  for (const root of roots) {
    for (const element of root.querySelectorAll(
      'button,a[href],[role="button"],[role="link"],input,textarea,select,[role="checkbox"],[role="radio"]',
    )) {
      if (scanned >= MAX_NODES) break;
      scanned += 1;
      if (!isCandidate(element) || !isVisible(element)) continue;
      if (
        element.tagName === "INPUT" &&
        ["password", "hidden", "file"].includes(element.type.toLowerCase())
      )
        continue;
      const label = accessibleLabel(element);
      if (!label) continue; // Icon-only and unnamed controls are not targetable.
      const elementHandle = crypto.randomUUID();
      const descriptor = {
        elementHandle,
        label,
        role: describeRole(element),
        elementType:
          element.tagName === "INPUT"
            ? element.type.toLowerCase()
            : element.tagName.toLowerCase(),
        highImpact: isHighImpactElement(element),
        sensitive: isSensitiveElement(element),
        destination: linkDestination(element),
      };
      elementHandles.set(elementHandle, {
        element,
        descriptor,
        revision: domRevision,
        documentToken,
        ownerDocument: element.ownerDocument,
        ownerDocumentToken: tokenForDocument(element.ownerDocument),
        createdAt: Date.now(),
      });
      result.push(descriptor);
    }
  }
  return result;
}

function classifyForm(form) {
  const pageLanguage = form.ownerDocument.documentElement.lang;
  const pageOrigin = form.ownerDocument.location.origin;
  const actionOrigin = formActionOrigin(form);
  const method = (form.getAttribute("method") || "get").toLowerCase();
  const controls = formControls(form);
  const buttons = controls.filter(
    (control) => control.tagName === "BUTTON" || isButtonInput(control),
  );
  const fields = controls.filter(
    (control) =>
      ["INPUT", "TEXTAREA", "SELECT"].includes(control.tagName) &&
      !isButtonInput(control),
  );
  const safe =
    !isHighImpactControl({
      pageLanguage,
      description: structuralDescription(form),
      formMethod: method,
      formActionOrigin: actionOrigin,
      pageOrigin,
    }) &&
    !controls.some((control) => control.tagName.includes("-")) &&
    !fields.some(
      (field) => isSensitiveElement(field) || isHighImpactElement(field),
    ) &&
    !buttons.some(
      (button) =>
        !accessibleLabel(button) ||
        isHighImpactControl({
          pageLanguage,
          description: structuralDescription(button),
        }),
    );
  return { method, actionOrigin, fields, safe };
}

function collectFormCatalog(roots) {
  formHandles.clear();
  const result = [];
  for (const root of roots) {
    for (const form of root.querySelectorAll("form")) {
      if (result.length >= 100) return result;
      if (!isVisible(form)) continue;
      const { method, actionOrigin, safe } = classifyForm(form);
      if (!safe) continue;
      const formHandle = crypto.randomUUID();
      formHandles.set(formHandle, {
        form,
        revision: domRevision,
        documentToken,
        ownerDocument: form.ownerDocument,
        ownerDocumentToken: tokenForDocument(form.ownerDocument),
        createdAt: Date.now(),
      });
      result.push({ formHandle, method, actionOrigin });
    }
  }
  return result;
}

function hasSensitiveTextContext(element) {
  let current = element;
  while (current && current !== element.ownerDocument.body) {
    const metadata = [
      current.id,
      typeof current.className === "string" ? current.className : "",
      current.getAttribute("aria-label"),
      current.getAttribute("name"),
      current.getAttribute("autocomplete"),
      current.getAttribute("type"),
      current.getAttribute("role"),
      current.getAttribute("data-testid"),
      current.getAttribute("title"),
      current.textContent,
    ]
      .filter(Boolean)
      .join(" ");
    if (isSensitiveTextContext(metadata)) return true;
    if (
      current.matches(
        "p,li,td,th,label,div,section,article,form,fieldset,dl,dd,dt",
      )
    ) {
      const root = current.getRootNode();
      if (root?.host) {
        current = root.host;
        continue;
      }
      break;
    }
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const root = current.getRootNode();
      current = root && root.host ? root.host : null;
    }
  }
  if (element.ownerDocument !== document) {
    const frame = frameOwners.get(element.ownerDocument);
    if (frame && hasSensitiveTextContext(frame)) return true;
  }
  return false;
}

function pageText(roots) {
  const parts = [];
  let length = 0;
  let count = 0;
  for (const root of roots) {
    const treeRoot = root.nodeType === 9 ? root.body : root;
    if (!treeRoot) continue;
    const ownerDocument = treeRoot.ownerDocument ?? root;
    const walker = ownerDocument.createTreeWalker(
      treeRoot,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          const parent = node.parentElement;
          if (!parent || !isVisible(parent)) return NodeFilter.FILTER_REJECT;
          if (
            closestAcrossShadow(
              parent,
              "script,style,noscript,template,textarea,select,option,input,iframe,canvas,svg,[contenteditable=true]",
            )
          )
            return NodeFilter.FILTER_REJECT;
          if (hasSensitiveTextContext(parent)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );
    while (walker.nextNode() && count < MAX_NODES && length < MAX_TEXT) {
      const value = cleanLabel(walker.currentNode.nodeValue);
      if (!value) continue;
      const part = value.slice(0, MAX_TEXT - length);
      parts.push(part);
      length += part.length;
      count += 1;
    }
    if (count >= MAX_NODES || length >= MAX_TEXT) break;
  }
  return {
    text: parts.join(" "),
    clipped: count >= MAX_NODES || length >= MAX_TEXT,
  };
}

function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function takePage(unread) {
  const page = {
    tabHandle: unread.tabHandle,
    title: unread.title,
    origin: unread.origin,
    text: "",
    cursor: unread.cursor,
    truncated: false,
    nodeCount: 0,
    elements: [],
    forms: [],
  };
  let budget = MAX_PAGE_BYTES - jsonBytes(page);
  const reserved = unread.text ? RESERVED_TEXT_BYTES : 0;
  const take = (source, target, handles, handleKey) => {
    while (source.length && target.length < MAX_PAGE_ELEMENTS) {
      const cost = jsonBytes(source[0]) + 1;
      if (cost > budget - reserved) return;
      budget -= cost;
      const item = source.shift();
      handles.get(item[handleKey]).createdAt = Date.now();
      target.push(item);
    }
  };
  take(unread.forms, page.forms, formHandles, "formHandle");
  take(unread.elements, page.elements, elementHandles, "elementHandle");

  page.text = unread.text.slice(0, Math.min(budget, MAX_PAGE_TEXT));
  while (jsonBytes(page.text) - 2 > budget) {
    page.text = page.text.slice(0, Math.floor(page.text.length * 0.8));
  }
  unread.text = unread.text.slice(page.text.length);
  page.nodeCount = Math.min(
    page.elements.length + page.forms.length,
    MAX_PAGE_ELEMENTS,
  );

  const more =
    unread.text.length > 0 ||
    unread.elements.length > 0 ||
    unread.forms.length > 0;
  if (!more) delete page.cursor;
  page.truncated = more || unread.clipped;
  unread.readAt = Date.now();
  unreadPage = more ? unread : undefined;
  return page;
}

function makeSnapshot(tabHandle) {
  flushPendingMutations();
  const roots = collectDocumentRoots();
  for (const root of roots) observeRoot(root);
  const elements = collectElementCatalog(roots);
  const forms = collectFormCatalog(roots);
  return takePage({
    cursor: crypto.randomUUID(),
    tabHandle,
    title: cleanLabel(document.title).slice(0, 512),
    origin: location.origin,
    revision: domRevision,
    elements,
    forms,
    ...pageText(roots),
  });
}

function readCursor(tabHandle, cursor) {
  flushPendingMutations();
  if (
    unreadPage?.cursor !== cursor ||
    unreadPage.tabHandle !== tabHandle ||
    Date.now() - unreadPage.readAt > CURSOR_TTL_MS ||
    unreadPage.revision !== domRevision
  ) {
    return resultError(
      "stale-target",
      "Page cursor expired or is no longer valid; read the page again",
    );
  }
  return { ok: true, page: takePage(unreadPage) };
}

function resolveElement(elementHandle) {
  flushPendingMutations();
  const record = elementHandles.get(elementHandle);
  if (
    !record ||
    record.documentToken !== documentToken ||
    record.ownerDocument !== record.element.ownerDocument ||
    !isCurrentDocument(record.ownerDocument) ||
    record.ownerDocumentToken !==
      tokenForDocument(record.element.ownerDocument) ||
    Date.now() - record.createdAt > HANDLE_TTL_MS ||
    record.revision !== domRevision ||
    !record.element.isConnected ||
    !isVisible(record.element) ||
    accessibleLabel(record.element) !== record.descriptor.label ||
    linkDestination(record.element) !== record.descriptor.destination
  ) {
    elementHandles.delete(elementHandle);
    return undefined;
  }
  return record;
}

function resultError(code, message) {
  return { ok: false, code, message };
}

function setNativeValue(element, value) {
  let prototype = Object.getPrototypeOf(element);
  let setter;
  while (prototype && !setter) {
    setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    prototype = Object.getPrototypeOf(prototype);
  }
  if (!setter) throw new Error("Unsupported field implementation");
  const view = element.ownerDocument.defaultView;
  setter.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
  element.dispatchEvent(new view.Event("change", { bubbles: true }));
}

function performMutation(action) {
  const record = resolveElement(action.elementHandle);
  if (!record)
    return resultError("stale-target", "Element changed after it was read");
  const element = record.element;
  if (isHighImpactElement(element))
    return resultError(
      "high-impact",
      "High-impact browser controls are blocked",
    );
  if (isSensitiveElement(element))
    return resultError(
      "sensitive-field",
      "Sensitive browser fields are blocked",
    );

  if (action.kind === "click") {
    if (
      element?.nodeType !== 1 ||
      !element.matches('button,a[href],[role="button"],[role="link"]')
    ) {
      return resultError(
        "unsupported",
        "Only named buttons and links can be clicked",
      );
    }
    // A button defaults to type=submit, but only submits when it has a
    // form owner. Form-owned submit buttons use the submission flow.
    if (
      element.tagName === "BUTTON" &&
      element.type === "submit" &&
      element.form
    ) {
      return resultError(
        "high-impact",
        "Form submit buttons require the separate form-submission flow",
      );
    }
    element.click();
    return { ok: true, action: "completed" };
  }

  if (action.kind === "fill") {
    if (!(
      (element.tagName === "INPUT" &&
        ["text", "email", "search", "url"].includes(element.type)) ||
      element.tagName === "TEXTAREA"
    )) {
      return resultError(
        "sensitive-field",
        "Only ordinary text fields can be filled",
      );
    }
    if (element.form && isSensitiveElement(element)) {
      return resultError(
        "sensitive-field",
        "The form field is sensitive or ambiguous",
      );
    }
    setNativeValue(element, action.value);
    return { ok: true, action: "completed" };
  }

  if (action.kind === "select") {
    if (element.tagName !== "SELECT") {
      return resultError("unsupported", "Target is not a select control");
    }
    const option = [...element.options].find(
      (item) => item.value === action.value && !item.disabled,
    );
    if (!option)
      return resultError(
        "stale-target",
        "Requested option is no longer available",
      );
    element.value = action.value;
    const view = element.ownerDocument.defaultView;
    element.dispatchEvent(new view.Event("input", { bubbles: true }));
    element.dispatchEvent(new view.Event("change", { bubbles: true }));
    return { ok: true, action: "completed" };
  }

  if (action.kind === "set-checked") {
    if (
      element.tagName !== "INPUT" ||
      !["checkbox", "radio"].includes(element.type)
    ) {
      return resultError(
        "unsupported",
        "Target is not a checkbox or radio control",
      );
    }
    element.checked = action.checked;
    const view = element.ownerDocument.defaultView;
    element.dispatchEvent(new view.Event("input", { bubbles: true }));
    element.dispatchEvent(new view.Event("change", { bubbles: true }));
    return { ok: true, action: "completed" };
  }

  return resultError("unsupported", "Unsupported browser mutation");
}

function safeKey(key) {
  return [
    "Escape",
    "Tab",
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Enter",
  ].includes(key);
}

function performSafeKey(key) {
  if (!safeKey(key)) return resultError("unsupported", "Key is not permitted");
  let active = document.activeElement;
  for (let depth = 0; depth < MAX_FRAME_DEPTH + 4; depth += 1) {
    if (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    if (active?.tagName === "IFRAME") {
      try {
        active = active.contentDocument?.activeElement ?? active;
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  if (key === "Enter" && active?.closest("form")) {
    return resultError(
      "high-impact",
      "Enter is blocked when it could submit a form",
    );
  }
  const ownerDocument = active?.ownerDocument ?? document;
  const target = active?.nodeType === 1 ? active : ownerDocument.body;
  const KeyboardEventConstructor = ownerDocument.defaultView.KeyboardEvent;
  target.dispatchEvent(
    new KeyboardEventConstructor("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    }),
  );
  target.dispatchEvent(
    new KeyboardEventConstructor("keyup", {
      key,
      bubbles: true,
      cancelable: true,
    }),
  );
  return { ok: true, action: "completed" };
}

function resolveForm(formHandle) {
  flushPendingMutations();
  const record = formHandles.get(formHandle);
  if (
    !record ||
    record.documentToken !== documentToken ||
    record.ownerDocument !== record.form.ownerDocument ||
    !isCurrentDocument(record.ownerDocument) ||
    record.ownerDocumentToken !== tokenForDocument(record.form.ownerDocument) ||
    record.revision !== domRevision ||
    Date.now() - record.createdAt > HANDLE_TTL_MS ||
    !record.form.isConnected ||
    !isVisible(record.form)
  ) {
    return resultError("stale-target", "Form changed after it was read");
  }
  const details = classifyForm(record.form);
  if (!details.safe) {
    return resultError(
      "high-impact",
      "Form is not an ordinary same-origin POST form",
    );
  }
  return { ok: true, record, details };
}

function describeField(field) {
  let value = field.value;
  if (["checkbox", "radio"].includes(field.type)) {
    value = field.checked ? "checked" : "not checked";
  } else if (field.tagName === "SELECT") {
    value = [...field.selectedOptions]
      .map((option) => cleanLabel(option.textContent))
      .join(", ");
  }
  return {
    label:
      accessibleLabel(field) ||
      (field.getAttribute("name") ?? "").slice(0, MAX_LABEL) ||
      "Unnamed field",
    type: field.type,
    value,
  };
}

function formValues(fields) {
  return JSON.stringify(
    fields.map((field) => [describeField(field), field.value]),
  );
}

function inspectForm(formHandle) {
  const resolved = resolveForm(formHandle);
  if (!resolved.ok) return resolved;
  const { record, details } = resolved;
  const inspection = {
    inspectionId: crypto.randomUUID(),
    method: details.method,
    actionOrigin: details.actionOrigin,
    fields: details.fields.map(describeField),
  };
  if (jsonBytes(inspection) > MAX_PAGE_BYTES) {
    return resultError(
      "unsupported",
      "The form is too large to display for exact approval",
    );
  }
  record.createdAt = Date.now();
  record.inspectionId = inspection.inspectionId;
  record.inspectedValues = formValues(details.fields);
  return { ok: true, inspection };
}

function submitOrdinaryForm({ formHandle, inspectionId }) {
  const resolved = resolveForm(formHandle);
  if (!resolved.ok) return resolved;
  const { record, details } = resolved;
  if (
    !record.inspectionId ||
    record.inspectionId !== inspectionId ||
    record.inspectedValues !== formValues(details.fields)
  ) {
    return resultError(
      "stale-target",
      "Form values changed after they were shown for approval",
    );
  }
  record.form.requestSubmit();
  return { ok: true, action: "completed" };
}

async function executeOperation(operation) {
  if (!operation || typeof operation !== "object") {
    return resultError("invalid-request", "Invalid page operation");
  }
  switch (operation.kind) {
    case "read-page":
      return { ok: true, page: makeSnapshot(operation.tabHandle) };
    case "read-cursor":
      return readCursor(operation.tabHandle, operation.cursor);
    case "wait": {
      if (!SAFE_SELECTOR.test(operation.selector)) {
        return resultError(
          "unsupported",
          "Selector is outside the safe bounded subset",
        );
      }
      const deadline =
        Date.now() + Math.min(Math.max(operation.timeoutMs, 100), 5000);
      while (Date.now() < deadline) {
        flushPendingMutations();
        const roots = collectDocumentRoots();
        for (const root of roots) observeRoot(root);
        const element = roots
          .map((root) => root.querySelector(operation.selector))
          .find((candidate) => candidate && isVisible(candidate));
        if (element) return { ok: true, action: "completed" };
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return resultError(
        "stale-target",
        "Selector did not appear before the timeout",
      );
    }
    case "scroll": {
      const amount = Math.min(Math.max(Number(operation.amount) || 0, 50), 800);
      const active = getDeepActiveElement();
      const view = active?.ownerDocument?.defaultView ?? window;
      view.scrollBy({
        top: operation.direction === "down" ? amount : -amount,
        behavior: "instant",
      });
      return { ok: true, action: "completed" };
    }
    case "click":
    case "fill":
    case "select":
    case "set-checked":
      return performMutation(operation);
    case "press-key":
      return performSafeKey(operation.key);
    case "action-plan": {
      if (
        !Array.isArray(operation.actions) ||
        operation.actions.length < 1 ||
        operation.actions.length > 8
      ) {
        return resultError(
          "invalid-request",
          "Action plan must contain one to eight actions",
        );
      }
      for (const [index, action] of operation.actions.entries()) {
        const result =
          action.kind === "press-key"
            ? performSafeKey(action.key)
            : performMutation(action);
        observer.takeRecords();
        if (!result.ok) {
          if (index) domRevision += 1;
          return resultError(
            result.code,
            `${result.message} (${index} of ${operation.actions.length} steps already ran)`,
          );
        }
      }
      domRevision += 1;
      return { ok: true, action: "completed" };
    }
    case "inspect-form":
      return inspectForm(operation.formHandle);
    case "submit-form":
      return submitOrdinaryForm(operation);
    default:
      return resultError("unsupported", "Unsupported page operation");
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    sender.id !== chrome.runtime.id ||
    (message?.type !== "continue:operation" &&
      message?.type !== "continue:ping")
  ) {
    return false;
  }
  if (message.type === "continue:ping") {
    sendResponse({ ok: true, documentToken });
    return false;
  }
  void executeOperation(message.operation)
    .then(sendResponse)
    .catch((error) =>
      sendResponse(
        resultError(
          "unsupported",
          error instanceof Error ? error.message : "Page adapter error",
        ),
      ),
    );
  return true;
});
