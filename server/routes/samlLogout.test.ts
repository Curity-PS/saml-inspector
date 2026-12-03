import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type * as LogoutModule from '../saml/logout';
import type * as MessageStoreModule from '../saml/messageStore';
import type { SigningMaterial } from '../saml/logout';

/**
 * End-to-end tests for the Single Logout routes, in strict mode (a real IdP
 * cert is configured, so inbound signatures are enforced). The test plays the
 * IdP: it signs LogoutRequest / LogoutResponse with its own keypair and
 * verifies what the SP sends with the SP cert.
 */

const IDP_SLO_REDIRECT = 'https://idp.test/slo-redirect';
const IDP_SLO_POST = 'https://idp.test/slo-post';
const SP_SLO = 'http://localhost:3001/saml/logout/callback';
const CLIENT = 'http://localhost:3000';
const USER = {
  nameID: 'johndoe',
  nameIDFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
  sessionIndex: 'sess-1'
};

let app: Express;
let idp: SigningMaterial;
let sp: SigningMaterial;
let logout: typeof LogoutModule;
let messageStore: typeof MessageStoreModule;
let configure: (sign: boolean, binding: 'HTTP-Redirect' | 'HTTP-POST') => void;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-logout-routes-'));
  const spKey = path.join(dir, 'sp.key.pem');
  const spCert = path.join(dir, 'sp.crt.pem');
  const idpKey = path.join(dir, 'idp.key.pem');
  const idpCert = path.join(dir, 'idp.crt.pem');

  const { ensureSpKeysExist } = await import('../saml/spKeys');
  ensureSpKeysExist({ keyPath: spKey, certPath: spCert });
  ensureSpKeysExist({ keyPath: idpKey, certPath: idpCert });
  sp = { keyPem: fs.readFileSync(spKey, 'utf8'), certPem: fs.readFileSync(spCert, 'utf8') };
  idp = { keyPem: fs.readFileSync(idpKey, 'utf8'), certPem: fs.readFileSync(idpCert, 'utf8') };

  // Env must be in place before config/env.ts is first imported.
  delete process.env.PORT;
  delete process.env.SAML_IDP_SKIP_CERT_VALIDATION;
  delete process.env.SAML_IDP_LOGOUT_REDIRECT_URL;
  delete process.env.SAML_IDP_LOGOUT_URL;
  delete process.env.SAML_SP_LOGOUT_CALLBACK_URL;
  delete process.env.CLIENT_ORIGIN;
  process.env.SAML_IDP_ENTRY_POINT = 'https://idp.test/sso';
  process.env.SAML_IDP_CERT = idp.certPem;
  process.env.SAML_IDP_LOGOUT_URL_REDIRECT = IDP_SLO_REDIRECT;
  process.env.SAML_IDP_LOGOUT_URL_POST = IDP_SLO_POST;
  process.env.SAML_SP_KEY_PATH = spKey;
  process.env.SAML_SP_CERT_PATH = spCert;

  const { createApp } = await import('../app');
  const state = await import('../state');
  const { buildSamlConfig } = await import('../config/samlConfig');
  const { registerSamlStrategy } = await import('../saml/strategy');
  logout = await import('../saml/logout');
  messageStore = await import('../saml/messageStore');

  configure = (sign, binding) => {
    const cfg = buildSamlConfig(sign, binding);
    state.setSamlConfig(cfg.samlConfig, cfg.isSamlConfigured);
    registerSamlStrategy(cfg);
  };
  configure(true, 'HTTP-Redirect');

  app = createApp();
  // Test-only sign-in: establishes a passport session without a SAML round
  // trip. Registered after createApp(), so session + passport already ran.
  app.post('/__test/login', (req, res) => {
    req.logIn(req.body as Express.User, (err) => res.status(err ? 500 : 204).end());
  });
});

beforeEach(() => {
  configure(true, 'HTTP-Redirect');
  messageStore.clear();
  logout.clearPendingLogoutRequests();
  logout.clearSeenLogoutRequests();
});

async function signedInAgent() {
  const agent = request.agent(app);
  await agent.post('/__test/login').send(USER).expect(204);
  const session = await agent.get('/api/session');
  expect(session.body.authenticated).toBe(true);
  return agent;
}

async function isAuthenticated(agent: ReturnType<typeof request.agent>): Promise<boolean> {
  return (await agent.get('/api/session')).body.authenticated as boolean;
}

function rawQueryOf(url: string): string {
  return url.slice(url.indexOf('?') + 1);
}

function formField(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (!value) throw new Error(`form field ${name} not found`);
  return value;
}

/** The IdP's LogoutResponse, delivered to the SP's SLO endpoint. */
function idpResponse(
  binding: 'HTTP-Redirect' | 'HTTP-POST',
  inResponseTo: string,
  opts: { signing?: SigningMaterial; statusCode?: string; statusMessage?: string } = {}
) {
  const { xml } = logout.buildLogoutResponse({
    issuer: 'https://idp.test/metadata',
    destination: SP_SLO,
    inResponseTo,
    statusCode: opts.statusCode,
    statusMessage: opts.statusMessage
  });
  return logout.encodeLogoutMessage({
    xml,
    type: 'LogoutResponse',
    binding,
    destination: SP_SLO,
    signing: opts.signing
  });
}

function idpRequest(binding: 'HTTP-Redirect' | 'HTTP-POST', signing: SigningMaterial | undefined) {
  const { id, xml } = logout.buildLogoutRequest({
    issuer: 'https://idp.test/metadata',
    destination: SP_SLO,
    nameID: USER.nameID,
    sessionIndex: USER.sessionIndex
  });
  const encoded = logout.encodeLogoutMessage({
    xml,
    type: 'LogoutRequest',
    binding,
    destination: SP_SLO,
    relayState: 'idp-state',
    signing
  });
  return { id, encoded };
}

describe('SP-initiated logout — HTTP-Redirect', () => {
  it('sends a signed LogoutRequest, ends the local session, and accepts the signed LogoutResponse', async () => {
    const agent = await signedInAgent();

    const res = await agent.get('/saml/logout').expect(302);
    const location = res.headers.location as string;
    expect(location.startsWith(`${IDP_SLO_REDIRECT}?SAMLRequest=`)).toBe(true);
    expect(logout.verifyRedirectSignature(rawQueryOf(location), sp.certPem)).toMatchObject({
      signed: true,
      valid: true
    });

    const sent = logout.parseLogoutMessage(
      logout.decodeLogoutPayload(
        new URL(location).searchParams.get('SAMLRequest') as string,
        'HTTP-Redirect'
      )
    );
    expect(sent).toMatchObject({
      type: 'LogoutRequest',
      destination: IDP_SLO_REDIRECT,
      issuer: 'http://localhost:3001/saml/metadata',
      nameID: 'johndoe',
      sessionIndexes: ['sess-1']
    });
    expect(await isAuthenticated(agent)).toBe(false);

    const captured = messageStore.getAll().requests[0];
    expect(captured).toMatchObject({
      signed: true,
      sigAlg: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
      logout: { direction: 'sent', binding: 'HTTP-Redirect' }
    });

    const response = idpResponse('HTTP-Redirect', sent.id as string, { signing: idp });
    const callbackPath = (response.url as string).slice('http://localhost:3001'.length);
    const done = await agent.get(callbackPath).expect(302);
    expect(done.headers.location).toBe(`${CLIENT}/?logout=true`);
    expect(messageStore.getAll().responses[0]).toMatchObject({
      signed: true,
      assertionSigned: false,
      logout: {
        direction: 'received',
        binding: 'HTTP-Redirect',
        signatureValid: true,
        statusCode: logout.STATUS_SUCCESS
      }
    });

    // Replay: the request ID is no longer pending.
    const replay = await agent.get(callbackPath).expect(302);
    expect(decodeURIComponent(replay.headers.location as string)).toMatch(
      /does not match a pending LogoutRequest/
    );
  });

  it('sends the LogoutRequest unsigned when signing is off', async () => {
    configure(false, 'HTTP-Redirect');
    const agent = await signedInAgent();
    const res = await agent.get('/saml/logout').expect(302);
    expect(res.headers.location).not.toContain('Signature=');
    expect(messageStore.getAll().requests[0]).toMatchObject({ signed: false });
  });

  it('rejects unsigned, wrongly signed, and failed LogoutResponses', async () => {
    const send = async (opts: Parameters<typeof idpResponse>[2]) => {
      const agent = await signedInAgent();
      const res = await agent.get('/saml/logout').expect(302);
      const id = logout.parseLogoutMessage(
        logout.decodeLogoutPayload(
          new URL(res.headers.location as string).searchParams.get('SAMLRequest') as string,
          'HTTP-Redirect'
        )
      ).id as string;
      const response = idpResponse('HTTP-Redirect', id, opts);
      const done = await agent
        .get((response.url as string).slice('http://localhost:3001'.length))
        .expect(302);
      return decodeURIComponent(done.headers.location as string);
    };

    expect(await send({})).toMatch(/error=LogoutResponse is not signed/);
    expect(await send({ signing: sp })).toMatch(/error=LogoutResponse signature is invalid/);
    expect(
      await send({
        signing: idp,
        statusCode: 'urn:oasis:names:tc:SAML:2.0:status:Responder',
        statusMessage: 'session store down'
      })
    ).toMatch(/error=IdP returned logout status Responder: session store down/);

    const rejected = messageStore.getAll().responses.map((r) => r.logout?.error);
    expect(rejected.every((e) => typeof e === 'string')).toBe(true);
  });
});

describe('SP-initiated logout — HTTP-POST', () => {
  it('sends an embedded-signature LogoutRequest via auto-submit form and accepts a POSTed response', async () => {
    configure(true, 'HTTP-POST');
    const agent = await signedInAgent();

    const res = await agent.get('/saml/logout').expect(200);
    expect(res.headers['content-type']).toMatch(/html/);
    expect(res.text).toContain(`action="${IDP_SLO_POST}"`);
    const xml = logout.decodeLogoutPayload(formField(res.text, 'SAMLRequest'), 'HTTP-POST');
    const verified = logout.verifyEmbeddedSignature(xml, sp.certPem);
    expect(verified).not.toBeNull();
    const sent = logout.parseLogoutMessage(verified as string);
    expect(sent).toMatchObject({ destination: IDP_SLO_POST, nameID: 'johndoe' });
    expect(await isAuthenticated(agent)).toBe(false);
    expect(messageStore.getAll().requests[0]).toMatchObject({
      signed: true,
      signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
      digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
      logout: { direction: 'sent', binding: 'HTTP-POST' }
    });

    const response = idpResponse('HTTP-POST', sent.id as string, { signing: idp });
    const done = await request(app)
      .post('/saml/logout/callback')
      .type('form')
      .send({ SAMLResponse: response.payload })
      .expect(302);
    expect(done.headers.location).toBe(`${CLIENT}/?logout=true`);
    expect(messageStore.getAll().responses[0]?.logout).toMatchObject({
      direction: 'received',
      binding: 'HTTP-POST',
      signatureValid: true
    });
  });
});

describe('IdP-initiated logout', () => {
  it('POST: verifies the request, ends the matching session without its cookie, answers with a signed Success', async () => {
    configure(true, 'HTTP-POST');
    const victim = await signedInAgent();
    const { id, encoded } = idpRequest('HTTP-POST', idp);

    // Cookie-less request: models the cross-site POST from the IdP, on which
    // SameSite=Lax session cookies are not sent.
    const res = await request(app)
      .post('/saml/logout/callback')
      .type('form')
      .send({ SAMLRequest: encoded.payload, RelayState: 'idp-state' })
      .expect(200);

    expect(res.text).toContain(`action="${IDP_SLO_POST}"`);
    expect(formField(res.text, 'RelayState')).toBe('idp-state');
    const xml = logout.decodeLogoutPayload(formField(res.text, 'SAMLResponse'), 'HTTP-POST');
    const verified = logout.verifyEmbeddedSignature(xml, sp.certPem);
    expect(verified).not.toBeNull();
    expect(logout.parseLogoutMessage(verified as string)).toMatchObject({
      type: 'LogoutResponse',
      inResponseTo: id,
      destination: IDP_SLO_POST,
      statusCode: logout.STATUS_SUCCESS
    });

    expect(await isAuthenticated(victim)).toBe(false);
    const all = messageStore.getAll();
    expect(all.requests[0]?.logout).toMatchObject({ direction: 'received', signatureValid: true });
    expect(all.responses[0]).toMatchObject({
      signed: true,
      logout: { direction: 'sent', statusCode: logout.STATUS_SUCCESS }
    });
  });

  it('Redirect: verifies the detached signature and answers with a signed redirect', async () => {
    const victim = await signedInAgent();
    const { id, encoded } = idpRequest('HTTP-Redirect', idp);

    const res = await request(app)
      .get((encoded.url as string).slice('http://localhost:3001'.length))
      .expect(302);
    const location = res.headers.location as string;
    expect(location.startsWith(`${IDP_SLO_REDIRECT}?SAMLResponse=`)).toBe(true);
    expect(logout.verifyRedirectSignature(rawQueryOf(location), sp.certPem).valid).toBe(true);
    const url = new URL(location);
    expect(url.searchParams.get('RelayState')).toBe('idp-state');
    expect(
      logout.parseLogoutMessage(
        logout.decodeLogoutPayload(url.searchParams.get('SAMLResponse') as string, 'HTTP-Redirect')
      )
    ).toMatchObject({ inResponseTo: id, statusCode: logout.STATUS_SUCCESS });
    expect(await isAuthenticated(victim)).toBe(false);
  });

  it('leaves other principals signed in', async () => {
    const bystander = request.agent(app);
    await bystander.post('/__test/login').send({ ...USER, nameID: 'janedoe' }).expect(204);
    const { encoded } = idpRequest('HTTP-POST', idp);
    await request(app)
      .post('/saml/logout/callback')
      .type('form')
      .send({ SAMLRequest: encoded.payload })
      .expect(302);
    expect(await isAuthenticated(bystander)).toBe(true);
  });

  it('leaves sessions without a SessionIndex alone when the request names one', async () => {
    const { sessionIndex: _omit, ...userWithoutIndex } = USER;
    const other = request.agent(app);
    await other.post('/__test/login').send(userWithoutIndex).expect(204);
    const victim = await signedInAgent();
    const { encoded } = idpRequest('HTTP-POST', idp);
    await request(app)
      .post('/saml/logout/callback')
      .type('form')
      .send({ SAMLRequest: encoded.payload })
      .expect(302);
    expect(await isAuthenticated(victim)).toBe(false);
    expect(await isAuthenticated(other)).toBe(true);
  });

  it('refuses a forged SAMLRequest smuggled next to a genuinely signed SAMLResponse', async () => {
    const victim = await signedInAgent();
    const signed = idpResponse('HTTP-Redirect', '_whatever', { signing: idp });
    const forged = idpRequest('HTTP-Redirect', undefined).encoded;
    const smuggled = new URL(forged.url as string).searchParams.get('SAMLRequest') as string;
    const path = (signed.url as string).slice('http://localhost:3001'.length);

    const res = await request(app)
      .get(`${path}&%53AMLRequest=${encodeURIComponent(smuggled)}`)
      .expect(400);
    expect(res.text).toMatch(/Percent-encoded parameter name/);
    expect(await isAuthenticated(victim)).toBe(true);
    expect(messageStore.getAll().requests).toHaveLength(0);
  });

  it('rejects a POST carrying both SAMLRequest and SAMLResponse', async () => {
    const { encoded } = idpRequest('HTTP-POST', idp);
    await request(app)
      .post('/saml/logout/callback')
      .type('form')
      .send({ SAMLRequest: encoded.payload, SAMLResponse: encoded.payload })
      .expect(400);
  });

  it('refuses a replayed LogoutRequest: sessions created after it survive', async () => {
    const { encoded } = idpRequest('HTTP-POST', idp);
    const post = () =>
      request(app)
        .post('/saml/logout/callback')
        .type('form')
        .send({ SAMLRequest: encoded.payload })
        .expect(302);

    const first = await signedInAgent();
    await post();
    expect(await isAuthenticated(first)).toBe(false);

    const second = await signedInAgent();
    const res = await post();
    const response = logout.parseLogoutMessage(
      logout.decodeLogoutPayload(
        new URL(res.headers.location as string).searchParams.get('SAMLResponse') as string,
        'HTTP-Redirect'
      )
    );
    expect(response.statusCode).toBe(logout.STATUS_REQUESTER);
    expect(await isAuthenticated(second)).toBe(true);
    expect(messageStore.getAll().requests.at(-1)?.logout?.error).toBe(
      'LogoutRequest ID has already been processed'
    );
  });

  it('refuses unsigned or forged requests: session survives and the IdP gets a Requester status', async () => {
    for (const signing of [undefined, sp]) {
      const victim = await signedInAgent();
      const { encoded } = idpRequest('HTTP-POST', signing);
      const res = await request(app)
        .post('/saml/logout/callback')
        .type('form')
        .send({ SAMLRequest: encoded.payload })
        .expect(302);

      const url = new URL(res.headers.location as string);
      const response = logout.parseLogoutMessage(
        logout.decodeLogoutPayload(url.searchParams.get('SAMLResponse') as string, 'HTTP-Redirect')
      );
      expect(response.statusCode).toBe(logout.STATUS_REQUESTER);
      expect(response.subStatusCode).toBe(logout.STATUS_REQUEST_DENIED);
      expect(await isAuthenticated(victim)).toBe(true);
    }
    expect(messageStore.getAll().requests.map((r) => r.logout?.error)).toEqual([
      'LogoutRequest is not signed',
      'LogoutRequest signature is invalid'
    ]);
  });
});

describe('fallbacks', () => {
  it('GET /saml/logout without a session is a local-only logout', async () => {
    const res = await request(app).get('/saml/logout').expect(302);
    expect(res.headers.location).toBe(CLIENT);
    expect(messageStore.getAll().requests).toHaveLength(0);
  });

  it('GET /saml/logout/callback without a SAML message keeps the plain-redirect behaviour', async () => {
    const agent = await signedInAgent();
    const res = await agent.get('/saml/logout/callback').expect(302);
    expect(res.headers.location).toBe(`${CLIENT}/?logout=true`);
    expect(await isAuthenticated(agent)).toBe(false);
  });

  it('records a deflate-bomb Redirect payload without re-inflating it', async () => {
    const bomb = zlib.deflateRawSync(Buffer.alloc(8 * 1024 * 1024, 'a')).toString('base64');
    await request(app)
      .get(`/saml/logout/callback?SAMLRequest=${encodeURIComponent(bomb)}`)
      .expect(302);
    const captured = messageStore.getAll().requests[0];
    expect(captured?.logout?.error).toMatch(/Could not decode/);
    expect(captured?.decoded).toMatchObject({ error: 'Payload could not be decoded' });
    expect(JSON.stringify(captured).length).toBeLessThan(64 * 1024);
  });

  it('POST /saml/logout/callback without a SAML message is a 400', async () => {
    await request(app).post('/saml/logout/callback').type('form').send({}).expect(400);
  });
});

describe('SP metadata + config snapshot', () => {
  it('advertises SingleLogoutService for both bindings', async () => {
    const res = await request(app).get('/saml/metadata').expect(200);
    const services = res.text.match(/<SingleLogoutService[^>]*>/g) ?? [];
    expect(services).toHaveLength(2);
    expect(services[0]).toContain('bindings:HTTP-POST');
    expect(services[1]).toContain('bindings:HTTP-Redirect');
    expect(services.every((s) => s.includes(`Location="${SP_SLO}"`))).toBe(true);
  });

  it('GET /api/config reports the logout mode, endpoint and binding', async () => {
    configure(true, 'HTTP-POST');
    const res = await request(app).get('/api/config').expect(200);
    expect(res.body).toMatchObject({
      logoutMode: 'slo',
      logoutUrl: IDP_SLO_POST,
      logoutBinding: 'HTTP-POST',
      logoutCallbackUrl: SP_SLO
    });
  });
});
