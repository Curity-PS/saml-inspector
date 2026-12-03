import * as crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { SignedXml } from 'xml-crypto';
import { DOMParser } from '@xmldom/xmldom';
import { MAX_INFLATED_BYTES } from './decode';

/**
 * SAML 2.0 Single Logout (SLO) wire-format helpers: build, sign, encode,
 * decode and verify <samlp:LogoutRequest> / <samlp:LogoutResponse>.
 *
 * Deliberately independent of passport-saml / node-saml. node-saml 5.x only
 * speaks HTTP-Redirect for logout (detached signature), and Curity ignores
 * Redirect-binding signatures — so a *verifiably* signed logout needs the
 * HTTP-POST binding with an embedded <ds:Signature>, which node-saml cannot
 * produce. Both bindings are implemented here for both directions.
 *
 * Everything in this module is pure (no Express, no global state) apart from
 * the small pending-request cache at the bottom.
 */

const NS_SAMLP = 'urn:oasis:names:tc:SAML:2.0:protocol';
const NS_SAML = 'urn:oasis:names:tc:SAML:2.0:assertion';
const NS_DS = 'http://www.w3.org/2000/09/xmldsig#';

const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const SHA256_DIGEST = 'http://www.w3.org/2001/04/xmlenc#sha256';
const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';

export const STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
export const STATUS_REQUESTER = 'urn:oasis:names:tc:SAML:2.0:status:Requester';
export const STATUS_RESPONDER = 'urn:oasis:names:tc:SAML:2.0:status:Responder';
export const STATUS_REQUEST_DENIED = 'urn:oasis:names:tc:SAML:2.0:status:RequestDenied';

/** Detached-signature algorithms accepted on inbound Redirect-binding messages. */
const REDIRECT_SIG_ALGS: Record<string, string> = {
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'RSA-SHA256',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384': 'RSA-SHA384',
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': 'RSA-SHA512'
};

/** Max accepted age of an inbound message's IssueInstant (strict mode). */
export const MAX_MESSAGE_AGE_MS = 5 * 60 * 1000;
/** Tolerated clock difference with the IdP, applied to IssueInstant (strict mode). */
export const CLOCK_SKEW_MS = 60 * 1000;

export type SamlBinding = 'HTTP-Redirect' | 'HTTP-POST';
export type LogoutMessageType = 'LogoutRequest' | 'LogoutResponse';
type SamlParam = 'SAMLRequest' | 'SAMLResponse';

export interface SigningMaterial {
  keyPem: string;
  certPem: string;
}

// ─── Building ─────────────────────────────────────────────────────────────

export function generateId(): string {
  // xs:ID must not start with a digit.
  return '_' + crypto.randomBytes(20).toString('hex');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeHtml(value: string): string {
  return escapeXml(value).replace(/'/g, '&#39;');
}

export interface LogoutRequestInput {
  issuer: string;
  destination: string;
  nameID: string;
  nameIDFormat?: string;
  nameQualifier?: string;
  spNameQualifier?: string;
  sessionIndex?: string;
  id?: string;
  issueInstant?: string;
}

export function buildLogoutRequest(input: LogoutRequestInput): { id: string; xml: string } {
  const id = input.id ?? generateId();
  const instant = input.issueInstant ?? new Date().toISOString();

  const nameIdAttrs = [
    input.nameIDFormat ? ` Format="${escapeXml(input.nameIDFormat)}"` : '',
    input.nameQualifier ? ` NameQualifier="${escapeXml(input.nameQualifier)}"` : '',
    input.spNameQualifier ? ` SPNameQualifier="${escapeXml(input.spNameQualifier)}"` : ''
  ].join('');

  // Child order is fixed by the SAML schema: Issuer, (Signature), NameID,
  // SessionIndex. The signature is inserted after Issuer at signing time.
  const xml =
    `<samlp:LogoutRequest xmlns:samlp="${NS_SAMLP}" xmlns:saml="${NS_SAML}"` +
    ` ID="${escapeXml(id)}" Version="2.0" IssueInstant="${escapeXml(instant)}"` +
    ` Destination="${escapeXml(input.destination)}">` +
    `<saml:Issuer>${escapeXml(input.issuer)}</saml:Issuer>` +
    `<saml:NameID${nameIdAttrs}>${escapeXml(input.nameID)}</saml:NameID>` +
    (input.sessionIndex
      ? `<samlp:SessionIndex>${escapeXml(input.sessionIndex)}</samlp:SessionIndex>`
      : '') +
    `</samlp:LogoutRequest>`;

  return { id, xml };
}

export interface LogoutResponseInput {
  issuer: string;
  destination: string;
  inResponseTo?: string;
  /** Top-level status code URI. Defaults to Success. */
  statusCode?: string;
  /** Optional second-level status code URI. */
  subStatusCode?: string;
  statusMessage?: string;
  id?: string;
  issueInstant?: string;
}

export function buildLogoutResponse(input: LogoutResponseInput): { id: string; xml: string } {
  const id = input.id ?? generateId();
  const instant = input.issueInstant ?? new Date().toISOString();
  const statusCode = input.statusCode ?? STATUS_SUCCESS;

  const statusCodeXml = input.subStatusCode
    ? `<samlp:StatusCode Value="${escapeXml(statusCode)}">` +
      `<samlp:StatusCode Value="${escapeXml(input.subStatusCode)}"/>` +
      `</samlp:StatusCode>`
    : `<samlp:StatusCode Value="${escapeXml(statusCode)}"/>`;

  const xml =
    `<samlp:LogoutResponse xmlns:samlp="${NS_SAMLP}" xmlns:saml="${NS_SAML}"` +
    ` ID="${escapeXml(id)}" Version="2.0" IssueInstant="${escapeXml(instant)}"` +
    ` Destination="${escapeXml(input.destination)}"` +
    (input.inResponseTo ? ` InResponseTo="${escapeXml(input.inResponseTo)}"` : '') +
    `>` +
    `<saml:Issuer>${escapeXml(input.issuer)}</saml:Issuer>` +
    `<samlp:Status>${statusCodeXml}` +
    (input.statusMessage
      ? `<samlp:StatusMessage>${escapeXml(input.statusMessage)}</samlp:StatusMessage>`
      : '') +
    `</samlp:Status>` +
    `</samlp:LogoutResponse>`;

  return { id, xml };
}

// ─── Signing + outbound encoding ──────────────────────────────────────────

/**
 * Embed an enveloped <ds:Signature> over the root element (HTTP-POST binding).
 * RSA-SHA256 + exclusive C14N + SHA-256 digest — the same algorithm set the
 * unsolicited flow uses, which is what Curity accepts. The signature is
 * placed immediately after <saml:Issuer>, as the SAML schema requires.
 */
export function signLogoutMessage(xml: string, { keyPem, certPem }: SigningMaterial): string {
  const sig = new SignedXml({
    privateKey: keyPem,
    publicCert: certPem,
    signatureAlgorithm: RSA_SHA256,
    canonicalizationAlgorithm: EXC_C14N
  });
  sig.addReference({
    xpath: '/*',
    digestAlgorithm: SHA256_DIGEST,
    transforms: [ENVELOPED, EXC_C14N]
  });
  sig.computeSignature(xml, {
    prefix: 'ds',
    location: { reference: "/*/*[local-name(.)='Issuer']", action: 'after' }
  });
  return sig.getSignedXml();
}

export interface EncodeInput {
  xml: string;
  type: LogoutMessageType;
  binding: SamlBinding;
  destination: string;
  relayState?: string;
  /** When present the message is signed (embedded for POST, detached for Redirect). */
  signing?: SigningMaterial;
}

export interface EncodedLogoutMessage {
  binding: SamlBinding;
  /** The XML as sent (includes the embedded signature for signed POST). */
  xml: string;
  /** Base64 payload as sent in SAMLRequest / SAMLResponse. */
  payload: string;
  signed: boolean;
  /** Redirect binding: full URL to send the browser to. */
  url?: string;
  /** POST binding: auto-submitting HTML form. */
  html?: string;
  /** Redirect binding, signed: detached signature params. */
  sigAlg?: string;
  signature?: string;
  relayState?: string;
}

export function encodeLogoutMessage(input: EncodeInput): EncodedLogoutMessage {
  const param: SamlParam = input.type === 'LogoutRequest' ? 'SAMLRequest' : 'SAMLResponse';

  if (input.binding === 'HTTP-POST') {
    const xml = input.signing ? signLogoutMessage(input.xml, input.signing) : input.xml;
    const payload = Buffer.from(xml, 'utf8').toString('base64');
    const html =
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>SAML Logout</title></head>` +
      `<body onload="document.forms[0].submit()">` +
      `<form method="post" action="${escapeHtml(input.destination)}">` +
      `<input type="hidden" name="${param}" value="${escapeHtml(payload)}"/>` +
      (input.relayState
        ? `<input type="hidden" name="RelayState" value="${escapeHtml(input.relayState)}"/>`
        : '') +
      `<noscript><button type="submit">Continue</button></noscript>` +
      `</form></body></html>`;
    return {
      binding: 'HTTP-POST',
      xml,
      payload,
      signed: !!input.signing,
      html,
      relayState: input.relayState
    };
  }

  // HTTP-Redirect: deflate + base64. The detached signature covers the exact
  // octets `SAMLRequest=…&RelayState=…&SigAlg=…` as they appear on the URL,
  // so the URL is assembled from that same string rather than re-encoded.
  const payload = zlib.deflateRawSync(Buffer.from(input.xml, 'utf8')).toString('base64');
  let query = `${param}=${encodeURIComponent(payload)}`;
  if (input.relayState) query += `&RelayState=${encodeURIComponent(input.relayState)}`;

  let sigAlg: string | undefined;
  let signature: string | undefined;
  if (input.signing) {
    sigAlg = RSA_SHA256;
    query += `&SigAlg=${encodeURIComponent(sigAlg)}`;
    signature = crypto.createSign('RSA-SHA256').update(query).sign(input.signing.keyPem, 'base64');
    query += `&Signature=${encodeURIComponent(signature)}`;
  }

  const separator = input.destination.includes('?') ? '&' : '?';
  return {
    binding: 'HTTP-Redirect',
    xml: input.xml,
    payload,
    signed: !!input.signing,
    url: `${input.destination}${separator}${query}`,
    sigAlg,
    signature,
    relayState: input.relayState
  };
}

// ─── Inbound decoding ─────────────────────────────────────────────────────

export interface ParsedLogoutMessage {
  type: LogoutMessageType;
  id?: string;
  issuer?: string;
  destination?: string;
  inResponseTo?: string;
  issueInstant?: string;
  notOnOrAfter?: string;
  nameID?: string;
  sessionIndexes: string[];
  statusCode?: string;
  subStatusCode?: string;
  statusMessage?: string;
  /** True iff the root element carries an embedded <ds:Signature> child. */
  hasEmbeddedSignature: boolean;
}

/** Base64 (+ raw-inflate for the Redirect binding) → XML string. */
export function decodeLogoutPayload(payload: string, binding: SamlBinding): string {
  const buffer = Buffer.from(payload, 'base64');
  if (binding === 'HTTP-POST') return buffer.toString('utf8');
  return zlib.inflateRawSync(buffer, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf8');
}

function parseDom(xml: string): Element {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('DOCTYPE is not allowed in SAML messages');
  const fail = (msg: string) => {
    throw new Error(`Malformed XML: ${msg}`);
  };
  const doc = new DOMParser({
    errorHandler: { warning: () => undefined, error: fail, fatalError: fail }
  }).parseFromString(xml, 'text/xml');
  const root = doc?.documentElement as unknown as Element | null;
  if (!root) throw new Error('Malformed XML: no root element');
  return root;
}

function childElements(parent: Element, ns: string, localName: string): Element[] {
  return Array.from(parent.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 &&
      (n as Element).localName === localName &&
      (n as Element).namespaceURI === ns
  );
}

function attr(el: Element, name: string): string | undefined {
  return el.getAttribute(name) || undefined;
}

function text(el: Element | undefined): string | undefined {
  const value = el?.textContent?.trim();
  return value || undefined;
}

export function parseLogoutMessage(xml: string): ParsedLogoutMessage {
  const root = parseDom(xml);
  if (
    root.namespaceURI !== NS_SAMLP ||
    (root.localName !== 'LogoutRequest' && root.localName !== 'LogoutResponse')
  ) {
    throw new Error(`Expected LogoutRequest or LogoutResponse, got <${root.nodeName}>`);
  }
  const type = root.localName as LogoutMessageType;

  const status = childElements(root, NS_SAMLP, 'Status')[0];
  const statusCodeEl = status ? childElements(status, NS_SAMLP, 'StatusCode')[0] : undefined;
  const subStatusCodeEl = statusCodeEl
    ? childElements(statusCodeEl, NS_SAMLP, 'StatusCode')[0]
    : undefined;

  return {
    type,
    id: attr(root, 'ID'),
    issuer: text(childElements(root, NS_SAML, 'Issuer')[0]),
    destination: attr(root, 'Destination'),
    inResponseTo: attr(root, 'InResponseTo'),
    issueInstant: attr(root, 'IssueInstant'),
    notOnOrAfter: attr(root, 'NotOnOrAfter'),
    nameID: text(childElements(root, NS_SAML, 'NameID')[0]),
    sessionIndexes: childElements(root, NS_SAMLP, 'SessionIndex')
      .map((el) => text(el))
      .filter((v): v is string => !!v),
    statusCode: statusCodeEl ? attr(statusCodeEl, 'Value') : undefined,
    subStatusCode: subStatusCodeEl ? attr(subStatusCodeEl, 'Value') : undefined,
    statusMessage: text(status ? childElements(status, NS_SAMLP, 'StatusMessage')[0] : undefined),
    hasEmbeddedSignature: childElements(root, NS_DS, 'Signature').length > 0
  };
}

// ─── Signature verification ───────────────────────────────────────────────

/** Accepts a full PEM or a bare base64 DER body (as found in IdP metadata). */
export function certToPem(cert: string): string {
  if (cert.includes('-----BEGIN')) return cert;
  const body = cert.replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * Verify the enveloped signature on the root element (HTTP-POST binding).
 *
 * Returns the canonical XML that the signature actually covers, or null when
 * verification fails. Callers must read message fields from the *returned*
 * XML, never from the original document — that is what defeats signature
 * wrapping (a validly signed element smuggled next to forged content).
 */
export function verifyEmbeddedSignature(xml: string, cert: string): string | null {
  const normalized = xml.replace(/\r\n?/g, '\n');
  let root: Element;
  try {
    root = parseDom(normalized);
  } catch {
    return null;
  }

  const signatures = childElements(root, NS_DS, 'Signature');
  if (signatures.length !== 1) return null;
  const signature = signatures[0];
  const rootId = root.getAttribute('ID');
  if (!signature || !rootId) return null;

  // Trust comes only from the configured IdP cert. Passing options makes
  // xml-crypto ignore any certificate embedded in the message's <KeyInfo>.
  const sig = new SignedXml({ publicCert: certToPem(cert), getCertFromKeyInfo: () => null });
  try {
    sig.loadSignature(signature as unknown as Node);
    const refs = sig.getReferences();
    if (refs.length !== 1 || refs[0]?.uri !== `#${rootId}`) return null;
    if (!sig.checkSignature(normalized)) return null;
    const signedRefs = sig.getSignedReferences();
    return signedRefs.length === 1 ? signedRefs[0] ?? null : null;
  } catch {
    return null;
  }
}

/** Query parameters that carry SAML protocol meaning on the Redirect binding. */
const REDIRECT_PROTOCOL_PARAMS = ['SAMLRequest', 'SAMLResponse', 'RelayState', 'SigAlg', 'Signature'];

/**
 * Raw (still percent-encoded) `key=value` tokens for the SAML protocol
 * parameters. Rejects anything that would let the parameters a framework
 * decodes differ from the octets a signature covers: a protocol key spelled
 * with percent-encoding (`%53AMLRequest`) or given more than once. Other
 * parameters are ignored.
 */
function scanRedirectQuery(rawQuery: string): Map<string, string> | { error: string } {
  const tokens = new Map<string, string>();
  for (const token of rawQuery.split('&')) {
    if (!token) continue;
    const rawKey = token.split('=')[0] ?? '';
    let key: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      key = rawKey;
    }
    if (!REDIRECT_PROTOCOL_PARAMS.includes(key)) continue;
    if (key !== rawKey) return { error: `Percent-encoded parameter name not allowed: ${rawKey}` };
    if (tokens.has(key)) return { error: `Duplicate ${key} parameter` };
    tokens.set(key, token);
  }
  return tokens;
}

function tokenValue(token: string): string {
  return token.slice(token.indexOf('=') + 1);
}

export interface RedirectMessage {
  param: SamlParam;
  /** Decoded (base64, still deflated) value of the message parameter. */
  payload: string;
  relayState?: string;
}

/**
 * Extract the SAML message from a Redirect-binding query string. Reads the
 * raw query rather than framework-parsed params, so the payload processed is
 * the exact token the detached signature is checked over.
 *
 * Returns null when the query carries no SAML message at all.
 */
export function parseRedirectQuery(rawQuery: string): RedirectMessage | { error: string } | null {
  const tokens = scanRedirectQuery(rawQuery);
  if ('error' in tokens) return tokens;
  const request = tokens.get('SAMLRequest');
  const response = tokens.get('SAMLResponse');
  if (!request && !response) return null;
  if (request && response) return { error: 'Both SAMLRequest and SAMLResponse are present' };
  const param: SamlParam = request ? 'SAMLRequest' : 'SAMLResponse';
  const relayToken = tokens.get('RelayState');
  try {
    // Base64 can contain a literal '+', so the payload is not form-decoded.
    const payload = decodeURIComponent(tokenValue((request ?? response) as string));
    const relayState = relayToken
      ? decodeURIComponent(tokenValue(relayToken).replace(/\+/g, ' '))
      : undefined;
    return { param, payload, relayState: relayState || undefined };
  } catch {
    return { error: 'Malformed percent-encoding in query' };
  }
}

export interface RedirectSignatureResult {
  signed: boolean;
  valid: boolean;
  sigAlg?: string;
  signature?: string;
  /** Decoded value of the SAMLRequest / SAMLResponse token the signature covers. */
  payload?: string;
  error?: string;
}

/**
 * Verify a detached Redirect-binding signature. Per the SAML bindings spec
 * the signature covers the *original* percent-encoded octets of
 * `SAMLRequest|SAMLResponse`, `RelayState` (if present) and `SigAlg`, in
 * that order — so this works on the raw query string, not parsed params.
 */
export function verifyRedirectSignature(rawQuery: string, cert: string): RedirectSignatureResult {
  const tokens = scanRedirectQuery(rawQuery);
  if ('error' in tokens) return { signed: true, valid: false, error: tokens.error };
  const signatureToken = tokens.get('Signature');
  const sigAlgToken = tokens.get('SigAlg');
  if (!signatureToken || !sigAlgToken) return { signed: false, valid: false };

  let sigAlg: string;
  let signature: string;
  try {
    sigAlg = decodeURIComponent(sigAlgToken.slice('SigAlg='.length));
    signature = decodeURIComponent(signatureToken.slice('Signature='.length));
  } catch {
    return { signed: true, valid: false, error: 'Malformed signature parameters' };
  }

  const nodeAlg = REDIRECT_SIG_ALGS[sigAlg];
  if (!nodeAlg) {
    return { signed: true, valid: false, sigAlg, signature, error: `Unsupported SigAlg: ${sigAlg}` };
  }

  const requestToken = tokens.get('SAMLRequest');
  const responseToken = tokens.get('SAMLResponse');
  if (requestToken && responseToken) {
    return {
      signed: true,
      valid: false,
      sigAlg,
      signature,
      error: 'Both SAMLRequest and SAMLResponse are present'
    };
  }
  const messageToken = requestToken ?? responseToken;
  if (!messageToken) return { signed: true, valid: false, sigAlg, signature };
  const relayStateToken = tokens.get('RelayState');
  const signedOctets = [messageToken, relayStateToken, sigAlgToken].filter(Boolean).join('&');

  try {
    const valid = crypto
      .createVerify(nodeAlg)
      .update(signedOctets)
      .verify(certToPem(cert), signature, 'base64');
    const payload = decodeURIComponent(tokenValue(messageToken));
    return { signed: true, valid, sigAlg, signature, payload };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { signed: true, valid: false, sigAlg, signature, error: message };
  }
}

// ─── Inbound processing (decode + verify + policy) ────────────────────────

export interface InboundInput {
  binding: SamlBinding;
  /** Base64 value of the SAMLRequest / SAMLResponse parameter. */
  payload: string;
  /** Redirect binding only: the raw query string exactly as received. */
  rawQuery?: string;
  /** IdP signing cert (PEM or bare base64). Omit when none is configured. */
  idpCert?: string;
  /**
   * When true the message must carry a valid signature and pass the
   * Destination / IssueInstant freshness / expiry checks. When false those are recorded but not
   * enforced (SAML_IDP_SKIP_CERT_VALIDATION mode).
   */
  strict: boolean;
  /** Our SLO endpoint — compared against the message's Destination. */
  expectedDestination?: string;
  now?: Date;
}

export interface InboundResult {
  /** Decoded XML as received (for display). Undefined if undecodable. */
  xml?: string;
  /** Parsed fields. In strict POST mode these come from the signed bytes only. */
  message?: ParsedLogoutMessage;
  signed: boolean;
  /** Undefined when no IdP cert was available to verify against. */
  signatureValid?: boolean;
  sigAlg?: string;
  signature?: string;
  /** Set when the message must be rejected. */
  error?: string;
}

export function processInboundLogout(input: InboundInput): InboundResult {
  let xml: string;
  let message: ParsedLogoutMessage;
  try {
    xml = decodeLogoutPayload(input.payload, input.binding);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { signed: false, error: `Could not decode SAML logout message: ${reason}` };
  }
  try {
    message = parseLogoutMessage(xml);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { xml, signed: false, error: reason };
  }

  const result: InboundResult = { xml, message, signed: false };

  if (input.binding === 'HTTP-Redirect') {
    const tokens = scanRedirectQuery(input.rawQuery ?? '');
    const hasDetached =
      !('error' in tokens) && tokens.has('Signature') && tokens.has('SigAlg');
    result.signed = hasDetached;
    if (hasDetached && input.idpCert) {
      const check = verifyRedirectSignature(input.rawQuery ?? '', input.idpCert);
      // The signature must cover the very payload being processed, not some
      // other message parameter riding along in the same query.
      const coversPayload = check.payload === input.payload;
      result.signatureValid = check.valid && coversPayload;
      result.sigAlg = check.sigAlg;
      result.signature = check.signature;
      if (check.valid && !coversPayload) {
        result.error = 'Signed message parameter does not match the processed payload';
      } else if (!check.valid && check.error) {
        result.error = check.error;
      }
    }
  } else {
    result.signed = message.hasEmbeddedSignature;
    if (message.hasEmbeddedSignature && input.idpCert) {
      const verifiedXml = verifyEmbeddedSignature(xml, input.idpCert);
      result.signatureValid = verifiedXml !== null;
      if (verifiedXml !== null) {
        // From here on only trust what the signature covers.
        try {
          result.message = parseLogoutMessage(verifiedXml);
        } catch {
          result.signatureValid = false;
        }
      }
    }
  }

  if (!input.strict) {
    // Lenient mode never rejects on signature/policy grounds; a failed
    // verification is still surfaced via signatureValid=false.
    delete result.error;
    return result;
  }

  if (!result.signed) {
    result.error = `${message.type} is not signed`;
    return result;
  }
  if (result.signatureValid !== true) {
    result.error = result.error ?? `${message.type} signature is invalid`;
    return result;
  }

  const verified = result.message ?? message;
  if (
    input.expectedDestination &&
    verified.destination &&
    verified.destination !== input.expectedDestination
  ) {
    result.error =
      `${verified.type} Destination mismatch. Expected: ${input.expectedDestination} ` +
      `Received: ${verified.destination}`;
    return result;
  }
  const now = (input.now ?? new Date()).getTime();
  const issuedAt = verified.issueInstant ? Date.parse(verified.issueInstant) : NaN;
  if (Number.isNaN(issuedAt)) {
    result.error = `${verified.type} has a missing or invalid IssueInstant`;
    return result;
  }
  if (issuedAt > now + CLOCK_SKEW_MS || now - issuedAt > MAX_MESSAGE_AGE_MS + CLOCK_SKEW_MS) {
    result.error = `${verified.type} is not fresh (IssueInstant=${verified.issueInstant})`;
    return result;
  }
  if (verified.notOnOrAfter) {
    const expiry = Date.parse(verified.notOnOrAfter);
    if (!Number.isNaN(expiry) && now >= expiry) {
      result.error = `${verified.type} has expired (NotOnOrAfter=${verified.notOnOrAfter})`;
      return result;
    }
  }
  return result;
}

// ─── Pending LogoutRequest IDs ────────────────────────────────────────────

/**
 * IDs of LogoutRequests we sent and have not yet seen a LogoutResponse for.
 * Process-local on purpose: the local session is destroyed the moment the
 * request goes out, so there is no session left to keep the ID in.
 */
const PENDING_TTL_MS = 10 * 60 * 1000;
const pendingRequests = new Map<string, number>();

export function rememberLogoutRequest(id: string, now: number = Date.now()): void {
  for (const [key, createdAt] of pendingRequests) {
    if (now - createdAt > PENDING_TTL_MS) pendingRequests.delete(key);
  }
  pendingRequests.set(id, now);
}

/** True iff `id` was a pending (unexpired) request. One-shot: removes it. */
export function consumeLogoutRequest(id: string, now: number = Date.now()): boolean {
  const createdAt = pendingRequests.get(id);
  if (createdAt === undefined) return false;
  pendingRequests.delete(id);
  return now - createdAt <= PENDING_TTL_MS;
}

export function clearPendingLogoutRequests(): void {
  pendingRequests.clear();
}

// ─── Processed inbound LogoutRequest IDs (replay protection) ─────────────

/**
 * IDs of inbound LogoutRequests already acted on. Entries only need to
 * outlive the IssueInstant freshness window — anything older is rejected as
 * stale before it gets here.
 */
const SEEN_TTL_MS = MAX_MESSAGE_AGE_MS + 2 * CLOCK_SKEW_MS;
const seenRequests = new Map<string, number>();

/** Records `id` as processed. False iff it was already seen (a replay). */
export function markLogoutRequestSeen(id: string, now: number = Date.now()): boolean {
  for (const [key, seenAt] of seenRequests) {
    if (now - seenAt > SEEN_TTL_MS) seenRequests.delete(key);
  }
  if (seenRequests.has(id)) return false;
  seenRequests.set(id, now);
  return true;
}

export function clearSeenLogoutRequests(): void {
  seenRequests.clear();
}
