import * as env from './env';
import type { SamlConfigState, SamlStrategyConfig } from '../types/domain';
import { readSpCert, readSpKey } from '../saml/spKeys';
import * as persisted from './persistedConfig';

/**
 * A placeholder X.509 used when SAML_IDP_SKIP_CERT_VALIDATION=true and no
 * real cert is configured. passport-saml requires *some* cert string even
 * when signature validation is disabled.
 */
export const PLACEHOLDER_CERT =
  'MIIDXTCCAkWgAwIBAgIJALmVVuDWu4NYMA0GCSqGSIb3DQEBCwUAMEUxCzAJBgNVBAYTAkFV' +
  'MRMwEQYDVQQIDApTb21lLVN0YXRlMSEwHwYDVQQKDBhJbnRlcm5ldCBXaWRnaXRzIFB0eSBM' +
  'dGQwHhcNMTYwODI3MjEzMjU3WhcNMjYwODI1MjEzMjU3WjBFMQswCQYDVQQGEwJBVTETMBEG' +
  'A1UECAwKU29tZS1TdGF0ZTEhMB8GA1UECgwYSW50ZXJuZXQgV2lkZ2l0cyBQdHkgTHRkMIIB' +
  'IjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAr1nYY1Qrll1ruB/FqlCRrr5nvuaqB+3A' +
  'M7bZR8qoIgLhRV6Oa0yW9zjh2yIc2ijkMvyJdaGqZ7xqFLJ9PpCBCZWnDQPU9C2tUbQNm0Ql' +
  'Y7yN7bVtGf3pUG1PTNLW/I9f5QGqDCRiGLdCJm8kMaQxl3xDYPPRuPBCJqvOsO8DwMuM1jf8' +
  'CXdxREPKqBvQQJZKJfLQJkqE6G8jBfLHg/QMf8j+QWQKcLWyWZ9iCwKCRnYFwjLhXCQlKH7m' +
  'JQx/D8QgU0ygChX7C+gp/q5PvyFvdFhUFX3LuTiPQ8lE5pG7e4LQRS7EHQhJXzQcQxOQgxGf' +
  'E3fcDFzVnPXdQZQgFwIDAQABo1AwTjAdBgNVHQ4EFgQU6CCWwRl2djnR5RfqT9RlYQ9TQJcw' +
  'HwYDVR0jBBgwFoAU6CCWwRl2djnR5RfqT9RlYQ9TQJcwDAYDVR0TBAUwAwEB/zANBgkqhkiG' +
  '9w0BAQsFAAOCAQEAZdJGEe3h5l8xPLhGrL0lXvZJ8qvmNRQFmVjUlPmO7VcRBP0P/Z0H1+1O' +
  'viHdCbk8H4gQRb3lKY3y6O1VXXT3GQj6LB5zUqMwdjXvL0CxSPJnXYqNVSVMwqGbN1xOgLzY' +
  'MH7bwjDfqQvQOVKJzQvZWJDcHgLOQlPQaYOhOBfHPZKYNBFqvLuKGfHLCQTMWMQxVzXLcf8W' +
  't0J0Y9dKYKFvHQqDJcLq/1Q8WjALpN1MxVPzJLvPbFVGELQNqWvBpCqPLlUMF7GqvDQfzUyQ' +
  'rqJhDKnKWK8P7HrBEZhNUvFxCHcL9XQJQR8dOc+ZnPTfHY3qvLkqJxOVPcPwBrRO0OPWsL9qhQ==';

/**
 * Pick the IdP SingleLogoutService location + binding to use for the logout
 * messages we send. Precedence: a manual SAML_IDP_LOGOUT_URL (used with the
 * preferred binding), then the metadata-advertised endpoint for the
 * preferred binding, then whichever binding the IdP does advertise.
 */
export function resolveLogoutEndpoint(preferred: 'HTTP-Redirect' | 'HTTP-POST'): {
  logoutUrl?: string;
  logoutBinding: 'HTTP-Redirect' | 'HTTP-POST';
} {
  const manual = process.env.SAML_IDP_LOGOUT_URL;
  if (manual) return { logoutUrl: manual, logoutBinding: preferred };

  const redirect = process.env.SAML_IDP_LOGOUT_URL_REDIRECT;
  const post = process.env.SAML_IDP_LOGOUT_URL_POST;
  const preferredUrl = preferred === 'HTTP-POST' ? post : redirect;
  if (preferredUrl) return { logoutUrl: preferredUrl, logoutBinding: preferred };
  if (redirect) return { logoutUrl: redirect, logoutBinding: 'HTTP-Redirect' };
  if (post) return { logoutUrl: post, logoutBinding: 'HTTP-POST' };
  return { logoutBinding: preferred };
}

/**
 * Build the passport-saml strategy config and decide whether SAML is
 * "configured enough" to register a real strategy.
 *
 * Reads SAML_IDP_ENTRY_POINT / SAML_IDP_CERT from process.env *at call time*
 * — bootstrap may have just populated them from an IdP metadata URL.
 */
export function buildSamlConfig(
  signAuthnRequests = persisted.read().signAuthnRequests ?? env.SAML_SP_SIGN_AUTHN_REQUESTS,
  authnRequestBinding?: 'HTTP-Redirect' | 'HTTP-POST'
): SamlConfigState {
  const entryPoint = process.env.SAML_IDP_ENTRY_POINT;
  const cert = process.env.SAML_IDP_CERT;
  const skipCertValidation = env.SAML_IDP_SKIP_CERT_VALIDATION;
  const hasCert = !!(cert && cert.length > 50);
  const isSamlConfigured = !!(entryPoint && (hasCert || skipCertValidation));

  // Resolve binding: honour explicit param, persisted preference, or fall
  // back to Redirect. Binding is independent of signing — passport-saml
  // supports both embedded (POST) and detached (Redirect) signatures.
  const resolvedBinding: 'HTTP-Redirect' | 'HTTP-POST' =
    authnRequestBinding ?? persisted.read().authnRequestBinding ?? 'HTTP-Redirect';

  const samlConfig: SamlStrategyConfig = {
    entryPoint: entryPoint || 'https://not-configured.example.com/saml',
    issuer: env.SAML_SP_ISSUER,
    callbackUrl: env.SAML_SP_CALLBACK_URL,
    idpCert: hasCert ? (cert as string) : PLACEHOLDER_CERT,
    wantAssertionsSigned: !skipCertValidation,
    wantAuthnResponseSigned: !skipCertValidation,
    validateInResponseTo: skipCertValidation ? 'never' : 'always',
    requestIdExpirationPeriodMs: 28_800_000,
    identifierFormat: null,
    acceptedClockSkewMs: -1,
    disableRequestedAuthnContext: true,
    forceAuthn: false,
    // Binding choice: user-controlled, independent of signing. passport-saml
    // signs differently per binding — POST embeds <ds:Signature> inside XML;
    // Redirect uses detached SigAlg+Signature query params. Note: Curity's
    // SAML IdP only validates embedded (POST) signatures; Redirect-binding
    // signatures are silently ignored by Curity's RedirectDecoder.
    authnRequestBinding: resolvedBinding,
    // HTTP-POST binding must not deflate (SAML spec) — the request body is
    // raw XML, base64-encoded. @node-saml deflates by default for both
    // bindings, so we set skipRequestCompression=true when using POST.
    // For Redirect, deflation is required (URL length limits).
    skipRequestCompression: resolvedBinding === 'HTTP-POST',
    ...resolveLogoutEndpoint(resolvedBinding),
    logoutCallbackUrl: env.SAML_SP_LOGOUT_CALLBACK_URL,
    signAuthnRequests
  };

  if (signAuthnRequests) {
    // Only attach signing material when the toggle is on. Reading from disk
    // here (vs. holding a cached PEM in memory) keeps bring-your-own-keys
    // via SAML_SP_KEY_PATH / SAML_SP_CERT_PATH effective without a restart.
    try {
      samlConfig.privateKey = readSpKey();
      samlConfig.publicCert = readSpCert();
      samlConfig.signatureAlgorithm = 'sha256';
      samlConfig.digestAlgorithm = 'sha256';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `⚠️  signAuthnRequests=true but SP key/cert unreadable (${message}). ` +
          `AuthnRequest will be sent UNSIGNED. Check SAML_SP_KEY_PATH / SAML_SP_CERT_PATH.`
      );
      samlConfig.signAuthnRequests = false;
    }
  }

  return { samlConfig, isSamlConfigured, hasCert, skipCertValidation };
}
