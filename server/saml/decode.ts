import * as zlib from 'node:zlib';
import * as xml2js from 'xml2js';
import type { DecodedSaml } from '../types/domain';

/** Cap on inflated payloads (guards against deflate bombs). */
export const MAX_INFLATED_BYTES = 1024 * 1024;
/** How much of an undecodable input to keep in a failure result. */
const MAX_RAW_ON_ERROR = 4096;

/**
 * Decode a SAML message (base64-encoded and optionally deflate-compressed).
 * Returns { xml, json, prettified } on success, or { error, raw } on failure.
 */
export function decodeSAML(samlString: string, isEncoded: boolean = true): DecodedSaml {
  try {
    let decoded = samlString;

    if (isEncoded) {
      const buffer = Buffer.from(samlString, 'base64');
      try {
        decoded = zlib.inflateRawSync(buffer, { maxOutputLength: MAX_INFLATED_BYTES }).toString();
      } catch (e) {
        // Not deflated → plain base64 (POST binding). Too large → refuse.
        if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') {
          return {
            error: `Inflated payload exceeds ${MAX_INFLATED_BYTES} bytes`,
            raw: samlString.slice(0, MAX_RAW_ON_ERROR)
          };
        }
        decoded = buffer.toString();
      }
    }

    let jsonResult: unknown = null;
    const parser = new xml2js.Parser({ explicitArray: false });
    parser.parseString(decoded, (err, result) => {
      if (!err) jsonResult = result;
    });

    return {
      xml: decoded,
      json: jsonResult,
      prettified: decoded.replace(/></g, '>\n<')
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message, raw: samlString.slice(0, MAX_RAW_ON_ERROR) };
  }
}
