import { Router, type Request, type Response } from 'express';
import * as env from '../config/env';
import * as state from '../state';
import * as messageStore from '../saml/messageStore';
import { PLACEHOLDER_CERT } from '../config/samlConfig';
import { decodeSAML } from '../saml/decode';
import { extractSignatureInfo } from '../saml/signatureInfo';
import {
  STATUS_REQUESTER,
  STATUS_REQUEST_DENIED,
  STATUS_SUCCESS,
  buildLogoutRequest,
  buildLogoutResponse,
  consumeLogoutRequest,
  encodeLogoutMessage,
  markLogoutRequestSeen,
  parseRedirectQuery,
  processInboundLogout,
  rememberLogoutRequest,
  type EncodedLogoutMessage,
  type InboundResult,
  type LogoutMessageType,
  type SamlBinding,
  type SigningMaterial
} from '../saml/logout';
import type { LogoutCaptureInfo, SamlStrategyConfig } from '../types/domain';

/**
 * SAML Single Logout endpoints.
 *
 *   GET      /saml/logout           SP-initiated: send a LogoutRequest to the IdP
 *   GET|POST /saml/logout/callback  our SingleLogoutService: receives the IdP's
 *                                   LogoutResponse (SP-initiated) or its
 *                                   LogoutRequest (IdP-initiated), over either
 *                                   HTTP-Redirect or HTTP-POST.
 *
 * Outbound messages are signed with the SP key when "Sign AuthnRequest" is
 * on. Inbound messages must carry a valid IdP signature unless
 * SAML_IDP_SKIP_CERT_VALIDATION=true.
 */
const router = Router();

/** The subset of the passport-saml profile that logout needs. */
interface SessionUser {
  nameID?: string;
  nameIDFormat?: string;
  nameQualifier?: string;
  spNameQualifier?: string;
  sessionIndex?: string;
}

function signingMaterial(cfg: SamlStrategyConfig): SigningMaterial | undefined {
  return cfg.signAuthnRequests && cfg.privateKey && cfg.publicCert
    ? { keyPem: cfg.privateKey, certPem: cfg.publicCert }
    : undefined;
}

/** IdP cert to verify inbound signatures against + whether to enforce them. */
function verificationPolicy(cfg: SamlStrategyConfig): { idpCert?: string; strict: boolean } {
  const idpCert = cfg.idpCert && cfg.idpCert !== PLACEHOLDER_CERT ? cfg.idpCert : undefined;
  return { idpCert, strict: !!idpCert && !env.SAML_IDP_SKIP_CERT_VALIDATION };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function clientRedirect(res: Response, query: string): void {
  res.redirect(`${env.CLIENT_ORIGIN}/?${query}`);
}

function deliver(res: Response, encoded: EncodedLogoutMessage): void {
  if (encoded.url) {
    res.redirect(encoded.url);
    return;
  }
  // Auto-submit form: never cache, it carries a one-shot signed message.
  res.set('Cache-Control', 'no-store').type('html').send(encoded.html);
}

/** Passport logout + destroy the express session. Never rejects. */
function endLocalSession(req: Request): Promise<void> {
  return new Promise((resolve) => {
    req.logout((err) => {
      if (err) console.error('❌ Logout error:', errorMessage(err));
      if (!req.session) {
        resolve();
        return;
      }
      req.session.destroy(() => resolve());
    });
  });
}

function matchesPrincipal(user: SessionUser | undefined, nameID: string, sessionIndexes: string[]) {
  if (!user || user.nameID !== nameID) return false;
  // Only an empty SessionIndex list means "all sessions"; named indexes must match.
  if (sessionIndexes.length === 0) return true;
  return !!user.sessionIndex && sessionIndexes.includes(user.sessionIndex);
}

/**
 * Terminate every local session belonging to the principal named in an IdP
 * LogoutRequest. Scans the session store rather than relying on the request's
 * own cookie: with the POST binding the browser makes a cross-site POST, and
 * SameSite=Lax cookies are not sent on those — so `req.user` is usually empty
 * exactly when it matters.
 */
async function terminateSessionsFor(
  req: Request,
  nameID: string,
  sessionIndexes: string[]
): Promise<number> {
  let terminated = 0;
  const currentSid = req.sessionID;

  if (matchesPrincipal(req.user as SessionUser | undefined, nameID, sessionIndexes)) {
    await endLocalSession(req);
    terminated++;
  }

  const store = req.sessionStore;
  if (typeof store.all !== 'function') return terminated;

  const sessions = await new Promise<Record<string, unknown>>((resolve) => {
    store.all?.((err, all) => {
      if (err || !all) {
        resolve({});
        return;
      }
      if (Array.isArray(all)) {
        const byId: Record<string, unknown> = {};
        for (const s of all) {
          const sid = (s as { id?: string }).id;
          if (sid) byId[sid] = s;
        }
        resolve(byId);
        return;
      }
      resolve(all as Record<string, unknown>);
    });
  });

  for (const [sid, data] of Object.entries(sessions)) {
    if (sid === currentSid) continue;
    const user = (data as { passport?: { user?: SessionUser } } | null)?.passport?.user;
    if (!matchesPrincipal(user, nameID, sessionIndexes)) continue;
    await new Promise<void>((resolve) => store.destroy(sid, () => resolve()));
    terminated++;
  }
  return terminated;
}

// ─── Inspector capture ────────────────────────────────────────────────────

/** How much of an undecodable inbound payload to keep in the message store. */
const MAX_RAW_CAPTURE = 4096;

function record(
  type: LogoutMessageType,
  raw: string,
  xml: string | undefined,
  fields: { signed: boolean; sigAlg?: string; signature?: string; relayState?: string },
  logout: LogoutCaptureInfo
): void {
  const timestamp = new Date().toISOString();
  // Reuse the XML already decoded under the inflation cap — never re-inflate
  // the raw payload, which may be a rejected deflate bomb.
  const captured = xml !== undefined ? raw : raw.slice(0, MAX_RAW_CAPTURE);
  const decoded =
    xml !== undefined
      ? decodeSAML(xml, false)
      : { error: 'Payload could not be decoded', raw: captured };
  // Embedded-signature algorithms; undefined for unsigned / detached.
  const { signatureAlgorithm, digestAlgorithm } = extractSignatureInfo(xml);
  const entry = {
    timestamp,
    raw: captured,
    decoded,
    ...fields,
    signatureAlgorithm,
    digestAlgorithm,
    logout
  };
  if (type === 'LogoutRequest') messageStore.recordRequest(entry);
  else messageStore.recordResponse({ ...entry, assertionSigned: false });
}

function recordSent(type: LogoutMessageType, encoded: EncodedLogoutMessage, statusCode?: string) {
  record(type, encoded.payload, encoded.xml, encoded, {
    direction: 'sent',
    binding: encoded.binding,
    statusCode
  });
  console.log(`✅ ${type} sent (binding=${encoded.binding}, signed=${encoded.signed}).`);
}

function recordReceived(
  type: LogoutMessageType,
  binding: SamlBinding,
  payload: string,
  result: InboundResult,
  relayState: string | undefined,
  error: string | undefined
) {
  record(
    type,
    payload,
    result.xml,
    { signed: result.signed, sigAlg: result.sigAlg, signature: result.signature, relayState },
    {
      direction: 'received',
      binding,
      signatureValid: result.signatureValid,
      statusCode: result.message?.statusCode,
      error
    }
  );
  console.log(
    `📩 ${type} received (binding=${binding}, signed=${result.signed}, ` +
      `signatureValid=${result.signatureValid ?? 'not checked'})${error ? ` — rejected: ${error}` : ''}`
  );
}

// ─── SP-initiated logout ──────────────────────────────────────────────────

router.get('/logout', async (req: Request, res: Response) => {
  const cfg = state.getSamlConfig();
  const user = req.user as SessionUser | undefined;
  // An explicit SAML_IDP_LOGOUT_REDIRECT_URL is the pre-SLO behaviour (plain
  // browser redirect to Curity's logout endpoint) and keeps precedence so
  // existing setups don't change underneath their owners.
  const legacyUrl = env.SAML_IDP_LOGOUT_REDIRECT_URL;

  if (!legacyUrl && cfg?.logoutUrl && state.isSamlConfigured() && user?.nameID) {
    let encoded: EncodedLogoutMessage;
    let requestId: string;
    try {
      const request = buildLogoutRequest({
        issuer: cfg.issuer,
        destination: cfg.logoutUrl,
        nameID: user.nameID,
        nameIDFormat: user.nameIDFormat,
        nameQualifier: user.nameQualifier,
        spNameQualifier: user.spNameQualifier,
        sessionIndex: user.sessionIndex
      });
      requestId = request.id;
      encoded = encodeLogoutMessage({
        xml: request.xml,
        type: 'LogoutRequest',
        binding: cfg.logoutBinding,
        destination: cfg.logoutUrl,
        signing: signingMaterial(cfg)
      });
    } catch (e) {
      console.error('❌ Failed to build LogoutRequest:', errorMessage(e));
      await endLocalSession(req);
      clientRedirect(
        res,
        `error=${encodeURIComponent(
          `Local session ended, but the LogoutRequest could not be built: ${errorMessage(e)}`
        )}`
      );
      return;
    }

    rememberLogoutRequest(requestId);
    recordSent('LogoutRequest', encoded);
    // The local session ends now, not when the LogoutResponse arrives — if
    // the IdP never answers the user must not stay signed in here.
    await endLocalSession(req);
    deliver(res, encoded);
    return;
  }

  await endLocalSession(req);
  if (legacyUrl) {
    console.log('🔓 Redirecting to IDP logout:', legacyUrl);
    res.redirect(legacyUrl);
  } else {
    console.log('⚠️  No IdP logout endpoint available, local session destroyed only');
    res.redirect(env.CLIENT_ORIGIN);
  }
});

// ─── SingleLogoutService (LogoutResponse + IdP-initiated LogoutRequest) ───

function shortStatus(statusCode: string | undefined): string {
  return statusCode ? statusCode.split(':').pop() ?? statusCode : 'missing';
}

async function handleLogoutResponse(
  req: Request,
  res: Response,
  cfg: SamlStrategyConfig,
  binding: SamlBinding,
  payload: string,
  relayState: string | undefined,
  rawQuery: string
): Promise<void> {
  const { idpCert, strict } = verificationPolicy(cfg);
  const result = processInboundLogout({
    binding,
    payload,
    rawQuery,
    idpCert,
    strict,
    expectedDestination: cfg.logoutCallbackUrl
  });
  const msg = result.message;
  let error = result.error;

  if (!error && msg?.type !== 'LogoutResponse') {
    error = 'Expected a LogoutResponse in the SAMLResponse parameter';
  }
  if (!error && msg) {
    // Always consume, so a response can't be replayed even in lenient mode.
    const matchesPending = msg.inResponseTo ? consumeLogoutRequest(msg.inResponseTo) : false;
    if (strict && !matchesPending) {
      error = msg.inResponseTo
        ? 'LogoutResponse InResponseTo does not match a pending LogoutRequest'
        : 'LogoutResponse has no InResponseTo';
    }
  }
  if (!error && msg?.statusCode !== STATUS_SUCCESS) {
    error =
      `IdP returned logout status ${shortStatus(msg?.statusCode)}` +
      (msg?.statusMessage ? `: ${msg.statusMessage}` : '');
  }

  recordReceived('LogoutResponse', binding, payload, result, relayState, error);

  if (error) {
    clientRedirect(res, `error=${encodeURIComponent(error)}`);
    return;
  }
  // Normally already gone (ended when the LogoutRequest was sent).
  await endLocalSession(req);
  clientRedirect(res, 'logout=true');
}

async function handleLogoutRequest(
  req: Request,
  res: Response,
  cfg: SamlStrategyConfig,
  binding: SamlBinding,
  payload: string,
  relayState: string | undefined,
  rawQuery: string
): Promise<void> {
  const { idpCert, strict } = verificationPolicy(cfg);
  const result = processInboundLogout({
    binding,
    payload,
    rawQuery,
    idpCert,
    strict,
    expectedDestination: cfg.logoutCallbackUrl
  });
  const msg = result.message;
  let error = result.error;

  if (!error && msg?.type !== 'LogoutRequest') {
    error = 'Expected a LogoutRequest in the SAMLRequest parameter';
  }
  if (!error && !msg?.nameID) error = 'LogoutRequest has no NameID';
  if (!error && msg) {
    // Remember the ID before acting on it, so a captured request can't be
    // replayed to end sessions created after it. Enforced in strict mode only.
    const firstSeen = msg.id ? markLogoutRequestSeen(msg.id) : false;
    if (strict && !firstSeen) {
      error = msg.id ? 'LogoutRequest ID has already been processed' : 'LogoutRequest has no ID';
    }
  }

  recordReceived('LogoutRequest', binding, payload, result, relayState, error);

  if (!error && msg?.nameID) {
    const terminated = await terminateSessionsFor(req, msg.nameID, msg.sessionIndexes);
    console.log(`🔓 IdP-initiated logout for ${msg.nameID}: ${terminated} local session(s) ended`);
  }

  // The LogoutResponse only ever goes to the *configured* IdP endpoint —
  // never to a location taken from the (possibly unverified) request.
  if (!cfg.logoutUrl) {
    if (error) res.status(400).type('text/plain').send(`Invalid LogoutRequest: ${error}`);
    else res.type('text/plain').send('Logged out');
    return;
  }

  const statusCode = error ? STATUS_REQUESTER : STATUS_SUCCESS;
  const response = buildLogoutResponse({
    issuer: cfg.issuer,
    destination: cfg.logoutUrl,
    inResponseTo: msg?.id,
    statusCode,
    subStatusCode: error ? STATUS_REQUEST_DENIED : undefined,
    statusMessage: error
  });
  const encoded = encodeLogoutMessage({
    xml: response.xml,
    type: 'LogoutResponse',
    binding: cfg.logoutBinding,
    destination: cfg.logoutUrl,
    relayState,
    signing: signingMaterial(cfg)
  });
  recordSent('LogoutResponse', encoded, statusCode);
  deliver(res, encoded);
}

/** The inbound SAML message, read from the binding's raw transport. */
function inboundMessage(
  req: Request,
  binding: SamlBinding,
  rawQuery: string
): { samlRequest?: string; samlResponse?: string; relayState?: string } | { error: string } {
  if (binding === 'HTTP-Redirect') {
    // Never from req.query: Express decodes parameter *names*, so a smuggled
    // `%53AMLRequest` would be processed while the signature check covers a
    // different token. parseRedirectQuery reads the exact signed octets.
    const parsed = parseRedirectQuery(rawQuery);
    if (!parsed || 'error' in parsed) return parsed ?? {};
    return {
      [parsed.param === 'SAMLRequest' ? 'samlRequest' : 'samlResponse']: parsed.payload,
      relayState: parsed.relayState
    };
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const samlRequest = str(body.SAMLRequest);
  const samlResponse = str(body.SAMLResponse);
  if (samlRequest && samlResponse) {
    return { error: 'Both SAMLRequest and SAMLResponse are present' };
  }
  return { samlRequest, samlResponse, relayState: str(body.RelayState) };
}

async function logoutCallback(req: Request, res: Response): Promise<void> {
  const binding: SamlBinding = req.method === 'POST' ? 'HTTP-POST' : 'HTTP-Redirect';
  const queryStart = req.originalUrl.indexOf('?');
  const rawQuery = queryStart >= 0 ? req.originalUrl.slice(queryStart + 1) : '';
  const inbound = inboundMessage(req, binding, rawQuery);
  if ('error' in inbound) {
    res.status(400).type('text/plain').send(`Invalid SAML logout message: ${inbound.error}`);
    return;
  }
  const { samlRequest, samlResponse, relayState } = inbound;

  if (samlRequest || samlResponse) {
    const cfg = state.getSamlConfig();
    if (!cfg || !state.isSamlConfigured()) {
      res.status(503).type('text/plain').send('SAML not configured');
      return;
    }
    try {
      if (samlRequest) {
        await handleLogoutRequest(req, res, cfg, binding, samlRequest, relayState, rawQuery);
      } else if (samlResponse) {
        await handleLogoutResponse(req, res, cfg, binding, samlResponse, relayState, rawQuery);
      }
    } catch (e) {
      console.error('❌ SAML logout processing failed:', errorMessage(e));
      clientRedirect(res, `error=${encodeURIComponent(`SAML logout failed: ${errorMessage(e)}`)}`);
    }
    return;
  }

  // No SAML message: the plain redirect target used with
  // SAML_IDP_LOGOUT_REDIRECT_URL (Curity's logout endpoint bounces here).
  if (binding === 'HTTP-POST') {
    res.status(400).type('text/plain').send('Missing SAMLRequest or SAMLResponse');
    return;
  }
  console.log('✅ IDP logout callback received');
  await endLocalSession(req);
  clientRedirect(res, 'logout=true');
}

router.get('/logout/callback', logoutCallback);
router.post('/logout/callback', logoutCallback);

export default router;
