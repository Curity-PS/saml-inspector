import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { ensureSpKeysExist } from './spKeys';
import {
  CLOCK_SKEW_MS,
  MAX_MESSAGE_AGE_MS,
  STATUS_SUCCESS,
  buildLogoutRequest,
  buildLogoutResponse,
  certToPem,
  clearPendingLogoutRequests,
  clearSeenLogoutRequests,
  consumeLogoutRequest,
  decodeLogoutPayload,
  encodeLogoutMessage,
  markLogoutRequestSeen,
  parseLogoutMessage,
  parseRedirectQuery,
  processInboundLogout,
  rememberLogoutRequest,
  signLogoutMessage,
  verifyEmbeddedSignature,
  verifyRedirectSignature,
  type SigningMaterial
} from './logout';

const NS_DS = 'http://www.w3.org/2000/09/xmldsig#';
const SP_SLO = 'http://localhost:3001/saml/logout/callback';
const IDP_SLO = 'https://idp.test/slo';

let idp: SigningMaterial;
let other: SigningMaterial;

function makePair(dir: string, name: string): SigningMaterial {
  const keyPath = path.join(dir, `${name}.key.pem`);
  const certPath = path.join(dir, `${name}.crt.pem`);
  ensureSpKeysExist({ keyPath, certPath });
  return { keyPem: fs.readFileSync(keyPath, 'utf8'), certPem: fs.readFileSync(certPath, 'utf8') };
}

beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-logout-test-'));
  idp = makePair(dir, 'idp');
  other = makePair(dir, 'other');
});

function elementChildren(xml: string): Element[] {
  const root = new DOMParser().parseFromString(xml, 'text/xml').documentElement;
  return Array.from(root?.childNodes ?? []).filter((n) => n.nodeType === 1) as unknown as Element[];
}

function rawQueryOf(url: string): string {
  return url.slice(url.indexOf('?') + 1);
}

describe('buildLogoutRequest / buildLogoutResponse', () => {
  it('emits Issuer, NameID, SessionIndex in schema order and round-trips through the parser', () => {
    const { id, xml } = buildLogoutRequest({
      issuer: 'http://sp.test/metadata',
      destination: IDP_SLO,
      nameID: 'johndoe',
      nameIDFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
      sessionIndex: 'sess-1'
    });
    expect(elementChildren(xml).map((c) => c.localName)).toEqual([
      'Issuer',
      'NameID',
      'SessionIndex'
    ]);
    expect(parseLogoutMessage(xml)).toMatchObject({
      type: 'LogoutRequest',
      id,
      issuer: 'http://sp.test/metadata',
      destination: IDP_SLO,
      nameID: 'johndoe',
      sessionIndexes: ['sess-1'],
      hasEmbeddedSignature: false
    });
  });

  it('escapes XML metacharacters in user-controlled values', () => {
    const { xml } = buildLogoutRequest({
      issuer: 'sp',
      destination: IDP_SLO,
      nameID: 'a<b>&"c'
    });
    expect(xml).toContain('a&lt;b&gt;&amp;&quot;c');
    expect(parseLogoutMessage(xml).nameID).toBe('a<b>&"c');
  });

  it('builds a LogoutResponse with nested status codes and InResponseTo', () => {
    const { xml } = buildLogoutResponse({
      issuer: 'sp',
      destination: IDP_SLO,
      inResponseTo: '_req1',
      statusCode: 'urn:oasis:names:tc:SAML:2.0:status:Requester',
      subStatusCode: 'urn:oasis:names:tc:SAML:2.0:status:RequestDenied',
      statusMessage: 'nope'
    });
    expect(parseLogoutMessage(xml)).toMatchObject({
      type: 'LogoutResponse',
      inResponseTo: '_req1',
      statusCode: 'urn:oasis:names:tc:SAML:2.0:status:Requester',
      subStatusCode: 'urn:oasis:names:tc:SAML:2.0:status:RequestDenied',
      statusMessage: 'nope'
    });
  });

  it('rejects non-logout documents and DOCTYPEs', () => {
    expect(() => parseLogoutMessage('<foo/>')).toThrow(/Expected LogoutRequest/);
    expect(() => parseLogoutMessage('<!DOCTYPE x [<!ENTITY a "b">]><x/>')).toThrow(/DOCTYPE/);
  });
});

describe('embedded signature (HTTP-POST binding)', () => {
  it('places <ds:Signature> immediately after <saml:Issuer> and verifies', () => {
    const { xml } = buildLogoutRequest({
      issuer: 'idp',
      destination: SP_SLO,
      nameID: 'johndoe',
      sessionIndex: 's1'
    });
    const signed = signLogoutMessage(xml, idp);
    const children = elementChildren(signed);
    expect(children.map((c) => c.localName)).toEqual([
      'Issuer',
      'Signature',
      'NameID',
      'SessionIndex'
    ]);
    expect(children[1]?.namespaceURI).toBe(NS_DS);
    expect(signed).toContain('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256');
    expect(signed).toContain('http://www.w3.org/2001/04/xmlenc#sha256');

    const verified = verifyEmbeddedSignature(signed, idp.certPem);
    expect(verified).not.toBeNull();
    expect(parseLogoutMessage(verified as string).nameID).toBe('johndoe');
  });

  it('accepts the IdP cert as a bare base64 body (metadata form)', () => {
    const bare = idp.certPem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    expect(certToPem(bare)).toContain('-----BEGIN CERTIFICATE-----');
    const signed = signLogoutMessage(
      buildLogoutResponse({ issuer: 'idp', destination: SP_SLO }).xml,
      idp
    );
    expect(verifyEmbeddedSignature(signed, bare)).not.toBeNull();
  });

  it('fails on tampering, on the wrong cert, and when unsigned', () => {
    const { xml } = buildLogoutRequest({ issuer: 'idp', destination: SP_SLO, nameID: 'johndoe' });
    const signed = signLogoutMessage(xml, idp);
    expect(verifyEmbeddedSignature(signed.replace('johndoe', 'janedoe'), idp.certPem)).toBeNull();
    expect(verifyEmbeddedSignature(signed, other.certPem)).toBeNull();
    expect(verifyEmbeddedSignature(xml, idp.certPem)).toBeNull();
  });

  it('ignores a certificate embedded in KeyInfo — only the configured cert is trusted', () => {
    // Signed by an attacker key whose own cert travels in <ds:KeyInfo>.
    const { xml } = buildLogoutRequest({ issuer: 'idp', destination: SP_SLO, nameID: 'johndoe' });
    const forged = signLogoutMessage(xml, other);
    expect(forged).toContain('X509Certificate');
    expect(verifyEmbeddedSignature(forged, idp.certPem)).toBeNull();
  });

  it('rejects signature wrapping (signature references a non-root element)', () => {
    const genuine = signLogoutMessage(
      buildLogoutRequest({ id: '_genuine', issuer: 'idp', destination: SP_SLO, nameID: 'johndoe' })
        .xml,
      idp
    );
    const signature = /<ds:Signature[\s\S]*<\/ds:Signature>/.exec(genuine)?.[0] ?? '';
    expect(signature).not.toBe('');
    // Forged outer request for a different user; the genuine signed request
    // is tucked into Extensions and its signature copied to the outer root.
    const wrapped =
      `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"` +
      ` xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_evil" Version="2.0"` +
      ` IssueInstant="2026-01-01T00:00:00Z" Destination="${SP_SLO}">` +
      `<saml:Issuer>idp</saml:Issuer>${signature}` +
      `<samlp:Extensions>${genuine}</samlp:Extensions>` +
      `<saml:NameID>victim</saml:NameID></samlp:LogoutRequest>`;
    expect(verifyEmbeddedSignature(wrapped, idp.certPem)).toBeNull();

    const result = processInboundLogout({
      binding: 'HTTP-POST',
      payload: Buffer.from(wrapped).toString('base64'),
      idpCert: idp.certPem,
      strict: true,
      expectedDestination: SP_SLO
    });
    expect(result.signatureValid).toBe(false);
    expect(result.error).toMatch(/signature is invalid/);
  });
});

describe('encodeLogoutMessage', () => {
  it('HTTP-POST: base64 (not deflated) payload inside an auto-submit form', () => {
    const { xml } = buildLogoutRequest({ issuer: 'sp', destination: IDP_SLO, nameID: 'johndoe' });
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutRequest',
      binding: 'HTTP-POST',
      destination: `${IDP_SLO}?a=1&b="2"`,
      relayState: 'rs<1>',
      signing: idp
    });
    expect(encoded.signed).toBe(true);
    expect(encoded.html).toContain('action="https://idp.test/slo?a=1&amp;b=&quot;2&quot;"');
    expect(encoded.html).toContain(`name="SAMLRequest" value="${encoded.payload}"`);
    expect(encoded.html).toContain('name="RelayState" value="rs&lt;1&gt;"');
    const decoded = decodeLogoutPayload(encoded.payload, 'HTTP-POST');
    expect(decoded).toBe(encoded.xml);
    expect(verifyEmbeddedSignature(decoded, idp.certPem)).not.toBeNull();
  });

  it('HTTP-Redirect: deflated payload with a detached signature that verifies', () => {
    const { xml } = buildLogoutResponse({ issuer: 'sp', destination: IDP_SLO });
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutResponse',
      binding: 'HTTP-Redirect',
      destination: IDP_SLO,
      relayState: 'state with spaces&stuff',
      signing: idp
    });
    const url = new URL(encoded.url as string);
    expect(url.origin + url.pathname).toBe(IDP_SLO);
    expect([...url.searchParams.keys()]).toEqual([
      'SAMLResponse',
      'RelayState',
      'SigAlg',
      'Signature'
    ]);
    expect(url.searchParams.get('RelayState')).toBe('state with spaces&stuff');
    expect(decodeLogoutPayload(url.searchParams.get('SAMLResponse') as string, 'HTTP-Redirect')).toBe(
      xml
    );
    // No embedded signature for the Redirect binding.
    expect(encoded.xml).not.toContain(NS_DS);

    const rawQuery = rawQueryOf(encoded.url as string);
    expect(verifyRedirectSignature(rawQuery, idp.certPem)).toMatchObject({
      signed: true,
      valid: true,
      sigAlg: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
    });
    expect(verifyRedirectSignature(rawQuery, other.certPem).valid).toBe(false);
    expect(
      verifyRedirectSignature(rawQuery.replace('RelayState=state', 'RelayState=other'), idp.certPem)
        .valid
    ).toBe(false);
  });

  it('HTTP-Redirect: appends to a destination that already has a query, unsigned when no key', () => {
    const { xml } = buildLogoutRequest({ issuer: 'sp', destination: IDP_SLO, nameID: 'x' });
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutRequest',
      binding: 'HTTP-Redirect',
      destination: `${IDP_SLO}?tenant=a`
    });
    expect(encoded.signed).toBe(false);
    expect(encoded.url).toMatch(/\?tenant=a&SAMLRequest=/);
    expect(encoded.url).not.toContain('Signature=');
    expect(verifyRedirectSignature(rawQueryOf(encoded.url as string), idp.certPem)).toEqual({
      signed: false,
      valid: false
    });
  });

  it('refuses to verify when a protocol parameter is percent-encoded or duplicated', () => {
    const { xml } = buildLogoutResponse({ issuer: 'idp', destination: SP_SLO });
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutResponse',
      binding: 'HTTP-Redirect',
      destination: SP_SLO,
      signing: idp
    });
    const rawQuery = rawQueryOf(encoded.url as string);
    expect(verifyRedirectSignature(rawQuery, idp.certPem).valid).toBe(true);
    expect(verifyRedirectSignature(`${rawQuery}&%53AMLRequest=forged`, idp.certPem)).toMatchObject({
      valid: false,
      error: expect.stringMatching(/Percent-encoded parameter name/)
    });
    expect(verifyRedirectSignature(`${rawQuery}&SAMLRequest=forged`, idp.certPem)).toMatchObject({
      valid: false,
      error: expect.stringMatching(/Both SAMLRequest and SAMLResponse/)
    });
    expect(verifyRedirectSignature(`SAMLResponse=forged&${rawQuery}`, idp.certPem)).toMatchObject({
      valid: false,
      error: expect.stringMatching(/Duplicate SAMLResponse/)
    });
  });

  it('rejects unsupported detached signature algorithms (e.g. RSA-SHA1)', () => {
    const raw =
      'SAMLRequest=abc&SigAlg=' +
      encodeURIComponent('http://www.w3.org/2000/09/xmldsig#rsa-sha1') +
      '&Signature=abc';
    const result = verifyRedirectSignature(raw, idp.certPem);
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/Unsupported SigAlg/);
  });
});

describe('parseRedirectQuery', () => {
  it('returns the message param, its raw-decoded payload, and the RelayState', () => {
    expect(parseRedirectQuery('SAMLRequest=ab%2Bc%3D&RelayState=a+b%20c&other=1')).toEqual({
      param: 'SAMLRequest',
      payload: 'ab+c=',
      relayState: 'a b c'
    });
    // A literal '+' in the payload is base64, not a form-encoded space.
    expect(parseRedirectQuery('SAMLResponse=ab+c')).toEqual({
      param: 'SAMLResponse',
      payload: 'ab+c',
      relayState: undefined
    });
  });

  it('is null without a SAML message, and ignores unrelated parameters', () => {
    expect(parseRedirectQuery('')).toBeNull();
    expect(parseRedirectQuery('state=x&%66oo=1&foo=2')).toBeNull();
  });

  it('rejects encoded protocol names, duplicates, both messages, and bad encoding', () => {
    expect(parseRedirectQuery('SAMLResponse=a&%53AMLRequest=b')).toEqual({
      error: expect.stringMatching(/Percent-encoded parameter name/)
    });
    expect(parseRedirectQuery('SAMLRequest=a&SAMLRequest=b')).toEqual({
      error: 'Duplicate SAMLRequest parameter'
    });
    expect(parseRedirectQuery('SAMLRequest=a&SAMLResponse=b')).toEqual({
      error: 'Both SAMLRequest and SAMLResponse are present'
    });
    expect(parseRedirectQuery('SAMLRequest=%E0%A4%A')).toEqual({
      error: 'Malformed percent-encoding in query'
    });
  });
});

describe('processInboundLogout', () => {
  function redirectInbound(signing: SigningMaterial | undefined, destination = SP_SLO) {
    const { xml } = buildLogoutResponse({
      issuer: 'idp',
      destination,
      inResponseTo: '_req',
      statusCode: STATUS_SUCCESS
    });
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutResponse',
      binding: 'HTTP-Redirect',
      destination,
      signing
    });
    return { payload: encoded.payload, rawQuery: rawQueryOf(encoded.url as string) };
  }

  it('strict: accepts a validly signed Redirect message', () => {
    const result = processInboundLogout({
      binding: 'HTTP-Redirect',
      ...redirectInbound(idp),
      idpCert: idp.certPem,
      strict: true,
      expectedDestination: SP_SLO
    });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ signed: true, signatureValid: true });
    expect(result.message?.inResponseTo).toBe('_req');
  });

  it('strict: rejects unsigned, wrongly signed, and misdirected messages', () => {
    const base = { binding: 'HTTP-Redirect' as const, idpCert: idp.certPem, strict: true };

    const unsigned = processInboundLogout({ ...base, ...redirectInbound(undefined) });
    expect(unsigned.error).toMatch(/not signed/);

    const wrongKey = processInboundLogout({ ...base, ...redirectInbound(other) });
    expect(wrongKey).toMatchObject({ signed: true, signatureValid: false });
    expect(wrongKey.error).toMatch(/signature is invalid/);

    const misdirected = processInboundLogout({
      ...base,
      ...redirectInbound(idp, 'https://elsewhere.test/slo'),
      expectedDestination: SP_SLO
    });
    expect(misdirected.error).toMatch(/Destination mismatch/);
  });

  it('strict: rejects an expired LogoutRequest', () => {
    const xml = buildLogoutRequest({ issuer: 'idp', destination: SP_SLO, nameID: 'johndoe' }).xml.replace(
      ' Version="2.0"',
      ' Version="2.0" NotOnOrAfter="2020-01-01T00:00:00Z"'
    );
    const encoded = encodeLogoutMessage({
      xml,
      type: 'LogoutRequest',
      binding: 'HTTP-POST',
      destination: SP_SLO,
      signing: idp
    });
    const result = processInboundLogout({
      binding: 'HTTP-POST',
      payload: encoded.payload,
      idpCert: idp.certPem,
      strict: true
    });
    expect(result.signatureValid).toBe(true);
    expect(result.error).toMatch(/expired/);
  });

  it('strict: rejects a payload other than the one the signature covers', () => {
    const signed = redirectInbound(idp);
    const forged = redirectInbound(undefined);
    const result = processInboundLogout({
      binding: 'HTTP-Redirect',
      payload: forged.payload,
      rawQuery: signed.rawQuery,
      idpCert: idp.certPem,
      strict: true
    });
    expect(result.signatureValid).toBe(false);
    expect(result.error).toMatch(/does not match the processed payload/);
  });

  it('strict: rejects a stale, future-dated, or missing IssueInstant', () => {
    const issued = Date.parse('2026-06-01T12:00:00Z');
    const check = (xml: string, now: number) =>
      processInboundLogout({
        binding: 'HTTP-POST',
        payload: encodeLogoutMessage({
          xml,
          type: 'LogoutRequest',
          binding: 'HTTP-POST',
          destination: SP_SLO,
          signing: idp
        }).payload,
        idpCert: idp.certPem,
        strict: true,
        now: new Date(now)
      }).error;
    const xml = buildLogoutRequest({
      issuer: 'idp',
      destination: SP_SLO,
      nameID: 'johndoe',
      issueInstant: new Date(issued).toISOString()
    }).xml;

    expect(check(xml, issued + MAX_MESSAGE_AGE_MS)).toBeUndefined();
    expect(check(xml, issued - CLOCK_SKEW_MS)).toBeUndefined();
    expect(check(xml, issued + MAX_MESSAGE_AGE_MS + CLOCK_SKEW_MS + 1)).toMatch(/not fresh/);
    expect(check(xml, issued - CLOCK_SKEW_MS - 1)).toMatch(/not fresh/);
    expect(check(xml.replace(/ IssueInstant="[^"]*"/, ''), issued)).toMatch(
      /missing or invalid IssueInstant/
    );
  });

  it('lenient: accepts unsigned, but still reports a bad signature when a cert is known', () => {
    const unsigned = processInboundLogout({
      binding: 'HTTP-Redirect',
      ...redirectInbound(undefined),
      strict: false
    });
    expect(unsigned.error).toBeUndefined();
    expect(unsigned.signed).toBe(false);
    expect(unsigned.signatureValid).toBeUndefined();

    const wrongKey = processInboundLogout({
      binding: 'HTTP-Redirect',
      ...redirectInbound(other),
      idpCert: idp.certPem,
      strict: false
    });
    expect(wrongKey.error).toBeUndefined();
    expect(wrongKey.signatureValid).toBe(false);
  });

  it('reports undecodable payloads instead of throwing', () => {
    const result = processInboundLogout({
      binding: 'HTTP-Redirect',
      payload: 'not-deflated',
      strict: true
    });
    expect(result.error).toMatch(/Could not decode/);
  });
});

describe('pending LogoutRequest cache', () => {
  it('is one-shot and expires', () => {
    clearPendingLogoutRequests();
    rememberLogoutRequest('_a', 1_000);
    expect(consumeLogoutRequest('_a', 2_000)).toBe(true);
    expect(consumeLogoutRequest('_a', 2_000)).toBe(false);
    expect(consumeLogoutRequest('_never', 2_000)).toBe(false);

    rememberLogoutRequest('_old', 0);
    expect(consumeLogoutRequest('_old', 11 * 60 * 1000)).toBe(false);
  });
});

describe('seen LogoutRequest cache', () => {
  it('flags a repeated ID until it ages out of the freshness window', () => {
    clearSeenLogoutRequests();
    expect(markLogoutRequestSeen('_a', 1_000)).toBe(true);
    expect(markLogoutRequestSeen('_a', 2_000)).toBe(false);
    expect(markLogoutRequestSeen('_b', 2_000)).toBe(true);
    expect(markLogoutRequestSeen('_a', 1_000 + MAX_MESSAGE_AGE_MS + 3 * CLOCK_SKEW_MS)).toBe(true);
  });
});
