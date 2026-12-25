const HIGH_IMPACT =
  /(^|[^\p{L}\p{N}_])(delete account|delete data|erase data|delete|remove account|close account|cancel subscription|cancel membership|unsubscribe|terminate account|deactivate account|purchase|buy now|place order|pay now|transfer|send money|wire transfer|withdraw|refund|reset password|change password|security settings|change security settings|two.factor|2fa|mfa|security key|recovery code|confirm payment|checkout|submit payment|download|upload|attach file|grant access|authorize|approve access|revoke access|revoke|export data|export|sign document|sign|überweisen|zahlung|kaufen|bestellen|konto löschen|daten löschen|konto schließen|entfernen|kündigen|abmelden|passwort zurücksetzen|passwort ändern|sicherheitseinstellungen|sicherheitsschlüssel|wiederherstellungscode|herunterladen|hochladen|datei hochladen|zugriff gewähren|autorisieren|widerrufen|exportieren|signieren|deaktivieren|zahlung bestätigen)(?=$|[^\p{L}\p{N}_])/iu;

const SENSITIVE_TEXT_CONTEXT =
  /\b(password|passcode|otp|totp|mfa|2fa|pin|passkey|webauthn|authenticator|backup code|one.time|one[-_ ]?time[-_ ]?code|current[-_ ]?password|new[-_ ]?password|verification|recovery|security key|security code|credit card|card number|cc[-_ ]?(number|csc|exp|name|type)|transaction[-_ ]?(amount|currency)|payment|cvv|cvc|iban|bank account|routing number|secret|api key|access token|username|login|passwort|kennwort|tan|kreditkarte|prüfcode|sicherheitscode|kontonummer|benutzername)\b/i;

export function isSensitiveTextContext(value) {
  return SENSITIVE_TEXT_CONTEXT.test(String(value ?? ""));
}

export function isSupportedPageLocale(language) {
  const primary = String(language ?? "")
    .trim()
    .toLowerCase()
    .split(/[-_]/, 1)[0];
  return primary === "en" || primary === "de";
}

export function isHighImpactControl({
  pageLanguage,
  description,
  type,
  hasDownloadAttribute = false,
  formMethod,
  formActionOrigin,
  pageOrigin,
}) {
  if (!isSupportedPageLocale(pageLanguage)) return true;
  if (HIGH_IMPACT.test(String(description ?? ""))) return true;
  if (hasDownloadAttribute) return true;
  if (
    ["submit", "reset", "file", "image"].includes(
      String(type ?? "").toLowerCase(),
    )
  ) {
    return true;
  }
  if (
    formMethod !== undefined &&
    (String(formMethod).toLowerCase() !== "post" ||
      formActionOrigin !== pageOrigin)
  ) {
    return true;
  }
  return false;
}
