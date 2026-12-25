import assert from "node:assert/strict";
import test from "node:test";

import {
  isHighImpactControl,
  isSensitiveTextContext,
  isSupportedPageLocale,
} from "../src/policy.js";

test("only English and German page declarations permit mutations", () => {
  for (const language of ["en", "en-US", "de", "de-DE"]) {
    assert.equal(isSupportedPageLocale(language), true, language);
  }
  for (const language of ["", undefined, "fr", "es-MX", "ar", "ja"]) {
    assert.equal(isSupportedPageLocale(language), false, String(language));
  }
});

test("English high-impact labels and data-transfer actions are denied", () => {
  for (const description of [
    "Delete account",
    "Cancel subscription",
    "Place order",
    "Authorize this app",
    "Download invoice",
    "Upload document",
    "Export data",
    "Revoke access",
    "Sign document",
    "Change security settings",
  ]) {
    assert.equal(
      isHighImpactControl({ pageLanguage: "en-US", description }),
      true,
      description,
    );
  }
});

test("German high-impact labels and data-transfer actions are denied", () => {
  for (const description of [
    "Konto löschen",
    "Konto schließen",
    "Zugriff gewähren",
    "Zahlung bestätigen",
    "Überweisen",
    "Herunterladen",
    "Datei hochladen",
  ]) {
    assert.equal(
      isHighImpactControl({ pageLanguage: "de-DE", description }),
      true,
      description,
    );
  }
});

test("unknown page locales fail closed for every mutation", () => {
  assert.equal(
    isHighImpactControl({
      pageLanguage: "fr-FR",
      description: "Open settings",
    }),
    true,
  );
  assert.equal(
    isHighImpactControl({
      pageLanguage: "",
      description: "Open settings",
    }),
    true,
  );
});

test("sensitive credential and payment text contexts are excluded", () => {
  for (const value of [
    "Password: ********",
    "Verification code",
    "IBAN account",
    "Kreditkarte",
    "TAN eingeben",
    "API key",
    "autocomplete=cc-number",
    "autocomplete=cc-csc",
    "autocomplete=one-time-code",
    "autocomplete=current-password",
    "Passkey",
    "WebAuthn",
    "Authenticator code",
    "PIN",
    "MFA",
  ]) {
    assert.equal(isSensitiveTextContext(value), true, value);
  }
  for (const value of ["Order status", "Company address", "Shipping method"]) {
    assert.equal(isSensitiveTextContext(value), false, value);
  }
});

test("only ordinary same-origin POST forms avoid the high-impact gate", () => {
  const base = {
    pageLanguage: "en",
    description: "Contact us",
    pageOrigin: "https://example.test",
  };
  assert.equal(
    isHighImpactControl({
      ...base,
      formMethod: "post",
      formActionOrigin: "https://example.test",
    }),
    false,
  );
  assert.equal(
    isHighImpactControl({
      ...base,
      formMethod: "get",
      formActionOrigin: "https://example.test",
    }),
    true,
  );
  assert.equal(
    isHighImpactControl({
      ...base,
      formMethod: "post",
      formActionOrigin: "https://other.test",
    }),
    true,
  );
});

test("download attributes and submit controls are denied", () => {
  assert.equal(
    isHighImpactControl({
      pageLanguage: "en",
      description: "Open report",
      hasDownloadAttribute: true,
    }),
    true,
  );
  assert.equal(
    isHighImpactControl({
      pageLanguage: "en",
      description: "Continue",
      type: "submit",
    }),
    true,
  );
  assert.equal(
    isHighImpactControl({
      pageLanguage: "en",
      description: "Open settings",
      type: "button",
    }),
    false,
  );
});
