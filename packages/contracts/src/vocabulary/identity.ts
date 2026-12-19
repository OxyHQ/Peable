/**
 * Peable's own Oxy application: the identity the gateway runs as (`OxyServer`'s
 * `applicationId`) and the one an Oxy service addresses when it calls the
 * gateway. One constant, so the gateway's accepted audience and the SDK's
 * requested one cannot name two different applications.
 */
export const PEABLE_OXY_APPLICATION_ID = '6a2f851751b784a86fd0e958';

/** The service-token audience of Peable's gateway (`oxy-service:<application id>`). */
export const PEABLE_SERVICE_AUDIENCE = `oxy-service:${PEABLE_OXY_APPLICATION_ID}`;

/**
 * The Oxy application "Oxy" (oxy's `OXY_CENTRAL_BILLING_APPLICATION_ID`). Its
 * Peable merchant, one per environment, is THE Oxy merchant: every first-party
 * product sells on it, each app inside its own app scope (ADR 0027 D2, oxy
 * ADR 0076). A verified first-party caller whose registry declares
 * `commerce: { merchant: 'oxy', app }` resolves to this application's merchant
 * in the caller's own environment.
 */
export const OXY_MERCHANT_APPLICATION_ID = 'e3d486b7-e529-4ba5-bf2f-63a20c6b948a';

/** The one `commerce.merchant` a first-party declaration may name (oxy ADR 0076). */
export const OXY_COMMERCE_MERCHANT = 'oxy';

/**
 * An app scope (`commerce.app`, a product's and a credit type's `app`): a
 * lowercase slug of 2 to 32 characters starting with a letter — oxy's
 * `COMMERCE_APP_SCOPE_PATTERN`, the same slug its registry test enforces.
 */
export const APP_SCOPE_SOURCE = '^[a-z][a-z0-9_]{1,31}$';
export const APP_SCOPE_PATTERN = new RegExp(APP_SCOPE_SOURCE);
