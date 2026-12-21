/**
 * @file src/guards/rules/image-mime-guard.mjs
 * BO-READ-02: Antigravity unsupported image header guard.
 *
 * Antigravity sniffs the content of a file passed to `read_file`. A file whose first four bytes are
 * `00 00 01 00` (ICO) or `00 00 02 00` (CUR, and also an uncompressed true-color TGA) is attached as
 * `image/x-icon`, which the API rejects with HTTP 400 "Unsupported mime type". The attachment stays in the
 * conversation history, so every later turn fails too (Google AI forum thread 214948, staff-acknowledged
 * 2026-12-17, no fix announced). Only that known-bad header is blocked; everything else fails open.
 */

import fs from 'node:fs';
import path from 'node:path';
import { noteSuppressed } from '../../storage/diagnostics.mjs';

const READ_TOOL_REGEX = /^(?:Read|read_file|view_file)$/i;
const HEADER_BYTES = 4;

function readHeader(absPath) {
  let fd = null;
  try {
    if (!fs.existsSync(absPath)) return null;
    fd = fs.openSync(absPath, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    return n === HEADER_BYTES ? buf : null;
  } catch (err) {
    noteSuppressed('guards:image_header_read', err);
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        noteSuppressed('guards:image_header_close', closeErr);
      }
    }
  }
}

/** True for the ICO (`00 00 01 00`) and CUR / uncompressed TGA (`00 00 02 00`) header. */
export function hasIconStyleHeader(buf) {
  return Boolean(
    buf && buf.length >= HEADER_BYTES && buf[0] === 0 && buf[1] === 0 && (buf[2] === 1 || buf[2] === 2) && buf[3] === 0
  );
}

/** @type {import('../../types.mjs').Rule} */
export default {
  id: 'BO-READ-02',
  hook: 'PreToolUse',
  stage: 'bounded_read',
  tools: READ_TOOL_REGEX,
  domain: 'read_clamp',
  category: 'unsupported_image_header',
  severity: 'high',
  defaultAction: 'deny',
  summary: 'Antigravity read of an ICO/CUR/TGA-style image header that permanently breaks the conversation',

  evaluate(ctx) {
    if (ctx.client !== 'antigravity' || !ctx.rawPath) return null;
    const absPath = path.isAbsolute(ctx.rawPath) ? ctx.rawPath : path.resolve(ctx.baseCwd || '', ctx.rawPath);
    if (!hasIconStyleHeader(readHeader(absPath))) return null;

    const reason =
      `[Burnoff BO-READ-02 Unsupported Image Header] ${path.basename(absPath)} starts with an ICO/CUR-style header ` +
      '(also used by uncompressed TGA). Antigravity attaches it as image/x-icon, the API rejects it with HTTP 400, ' +
      'and the attachment stays in history, so every later turn in this conversation fails. ' +
      'Convert the file to PNG or JPEG first, or inspect it with a shell command instead.';
    return {
      verdict: {
        triggered: true,
        detectorId: 'BO-READ-02',
        subType: 'UNSUPPORTED_IMAGE_HEADER',
        decision: 'deny',
        action: 'deny',
        reason,
        additionalContext: reason
      }
    };
  }
};
