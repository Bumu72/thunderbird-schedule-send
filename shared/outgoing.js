/* Schedule Send – turns a scheduled draft into the email that is sent.
 *
 * Used when an email is sent without a compose window (see
 * experiments/quietSend). When Thunderbird sends a draft from its compose
 * window, it changes a few things on the way out. This does the same, so the
 * email looks exactly like one you sent by hand:
 *  - a fresh Date and Message-ID;
 *  - no draft-only headers (X-Mozilla-Draft-Info, X-Identity-Key, Fcc, …).
 *    Bcc stays in the file: Thunderbird leaves it out of what it delivers and
 *    keeps it in the Sent copy, as usual;
 *  - the read receipt and delivery status requests saved with the draft;
 *  - "undisclosed-recipients" in To when there is only Bcc;
 *  - the Send Format. Drafts are always saved as HTML only. Thunderbird sends
 *    plain text when the email has no formatting, otherwise HTML plus a plain
 *    text version (or what you picked under Options › Send Format).
 * Emails that need more than that (signed or encrypted, FileLink attachments,
 * newsgroups) are reported, so they can be sent from a compose window instead.
 *
 * Messages are handled as "binary strings": one character per byte.
 */
"use strict";

var ScheduleOutgoing = (() => {
  const CRLF = "\r\n";
  // Headers that only drafts have (plus the add-on's own), and the two that
  // get new values.
  const DROPPED = new Set([
    "date",
    "message-id",
    "x-mozilla-status",
    "x-mozilla-status2",
    "x-mozilla-keys",
    "x-mozilla-draft-info",
    "x-identity-key",
    "x-account-key",
    "fcc",
    "x-enigmail-draft-status",
    "x-schedule-send-at",
  ]);
  // nsIMsgCompSendFormat
  const FORMAT = { AUTO: 0, PLAIN: 1, HTML: 2, BOTH: 3 };
  // nsIMsgCompConvertible
  const PLAIN = 1;
  const YES = 2;
  const ALTERING = 3;
  const NO = 4;
  // MimeEncoder's LINELENGTH_ENCODING_THRESHOLD: longer lines need encoding.
  const MAX_LINE = 990;

  // ------------------------------------------------------------------------
  // Bytes and text

  function bytesToBinary(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return out;
  }

  function binaryToBytes(text) {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      bytes[i] = text.charCodeAt(i) & 0xff;
    }
    return bytes;
  }

  const toUtf8 = text => bytesToBinary(new TextEncoder().encode(text));
  const fromUtf8 = binary => new TextDecoder().decode(binaryToBytes(binary));

  /** "Fri, 20 Nov 2026 10:17:42 +0100" in this computer's time zone. */
  function mailDate(ms) {
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, "0");
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const offset = -d.getTimezoneOffset();
    const zone = `${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
    return `${days[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`;
  }

  function randomBoundary() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const values = crypto.getRandomValues(new Uint8Array(24));
    return "------------" + Array.from(values, v => chars[v % chars.length]).join("");
  }

  // ------------------------------------------------------------------------
  // MIME structure

  /** A message or MIME part: its header fields and its body. */
  function splitPart(text) {
    if (text.startsWith(CRLF)) {
      return { fields: [], body: text.slice(2) };
    }
    const end = text.indexOf(CRLF + CRLF);
    if (end < 0) {
      return { fields: parseFields(text), body: "" };
    }
    return { fields: parseFields(text.slice(0, end)), body: text.slice(end + 4) };
  }

  /** Header fields in order, as { name (lower case), raw (folded, no final CRLF) }. */
  function parseFields(head) {
    const fields = [];
    for (const line of head.split(CRLF)) {
      if (/^[ \t]/.test(line) && fields.length) {
        fields[fields.length - 1].raw += CRLF + line;
      } else {
        // Skip anything that isn't "Name: value" (an mbox "From - …" line, say).
        const name = /^([!-9;-~]+)[ \t]*:/.exec(line)?.[1];
        if (name) {
          fields.push({ name: name.toLowerCase(), raw: line });
        }
      }
    }
    return fields;
  }

  const valueOf = field => field.raw.slice(field.raw.indexOf(":") + 1).replace(/\r\n(?=[ \t])/g, "").trim();

  function get(fields, name) {
    const field = fields.find(f => f.name === name);
    return field ? valueOf(field) : "";
  }

  /** "text/html; charset=UTF-8" → { type: "text/html", params: { charset: "UTF-8" } } */
  function contentType(value) {
    const type = (value.split(";", 1)[0] || "").trim().toLowerCase() || "text/plain";
    const params = {};
    const re = /;\s*([^=\s;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g;
    let m;
    while ((m = re.exec(value))) {
      params[m[1].toLowerCase()] = m[2].trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1");
    }
    return { type, params };
  }

  const typeOf = fields => contentType(get(fields, "content-type"));

  /** [start, end) of each part of a multipart body. */
  function partRanges(body, boundary) {
    const delimiter = "--" + boundary;
    const ranges = [];
    let start = -1;
    let from = 0;
    for (;;) {
      const at = body.indexOf(delimiter, from);
      if (at < 0) {
        break;
      }
      const lineEnd = body.indexOf(CRLF, at);
      const rest = body.slice(at + delimiter.length, lineEnd < 0 ? body.length : lineEnd);
      const closing = rest.startsWith("--");
      if ((at > 0 && body.slice(at - 2, at) !== CRLF) || !(closing || /^[ \t]*$/.test(rest))) {
        from = at + delimiter.length;
        continue;
      }
      if (start >= 0) {
        // The line break before a delimiter belongs to the delimiter.
        ranges.push([start, at > 0 ? at - 2 : at]);
      }
      if (closing || lineEnd < 0) {
        break;
      }
      start = lineEnd + 2;
      from = start;
    }
    return ranges;
  }

  function decodeBody(fields, body) {
    const encoding = get(fields, "content-transfer-encoding").toLowerCase();
    let bytes = body;
    if (encoding === "base64") {
      bytes = atob(body.replace(/[^A-Za-z0-9+/=]/g, ""));
    } else if (encoding === "quoted-printable") {
      bytes = body.replace(/=\r\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (all, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    const charset = typeOf(fields).params.charset || "utf-8";
    try {
      return new TextDecoder(charset).decode(binaryToBytes(bytes));
    } catch (e) {
      return fromUtf8(bytes);
    }
  }

  /** The HTML of a text/html part, or of the text/html root of a multipart/related part. */
  function htmlOf(part) {
    const { type, params } = typeOf(part.fields);
    if (type === "text/html") {
      return decodeBody(part.fields, part.body);
    }
    if (type === "multipart/related" && params.boundary) {
      const [first] = partRanges(part.body, params.boundary);
      const root = first && splitPart(part.body.slice(first[0], first[1]));
      if (root && typeOf(root.fields).type === "text/html") {
        return decodeBody(root.fields, root.body);
      }
    }
    return null;
  }

  // ------------------------------------------------------------------------
  // Send Format: Thunderbird's "can this HTML go out as plain text?" check
  // (nsMsgCompose::TagConvertible and BodyConvertible), rule for rule.

  function tagConvertible(el) {
    const name = el.localName.toLowerCase();
    const attr = n => el.getAttribute(n) ?? "";
    if (attr("style")) {
      return NO;
    }
    const cls = attr("class");
    if (cls) {
      // Thunderbird's own moz-* classes (moz-signature, moz-cite-prefix) are fine.
      return /^moz-/i.test(cls) ? PLAIN : NO;
    }
    if (attr("id") || attr("align") || attr("title")) {
      return NO;
    }
    let result = NO;
    if (name === "font") {
      if (attr("size")) {
        return NO;
      }
      if (attr("face").toLowerCase() === "monospace") {
        result = PLAIN;
      }
    }
    if (["br", "p", "tt", "html", "head", "meta", "title"].includes(name)) {
      return PLAIN;
    }
    if (["ul", "ol", "li", "dl", "dt", "dd"].includes(name)) {
      return YES;
    }
    if (["h1", "h2", "h3", "h4", "h5", "h6", "hr", "pre", "em", "strong", "code", "b", "i", "u"].includes(name)) {
      return ALTERING;
    }
    if (name === "body") {
      if (el.hasAttribute("background") || el.hasAttribute("dir")) {
        return NO;
      }
      if (el.hasAttribute("text") && attr("text") !== "#000000") {
        return ALTERING;
      }
      if (el.hasAttribute("bgcolor") && attr("bgcolor").toLowerCase() !== "#ffffff") {
        return ALTERING;
      }
      return PLAIN;
    }
    if (name === "blockquote") {
      return attr("type").toLowerCase() === "cite" ? PLAIN : YES;
    }
    if (name === "a") {
      // A link whose text is its address, as typed.
      const first = el.childNodes[0];
      return first && (first.nodeValue ?? "") === attr("href") ? PLAIN : ALTERING;
    }
    if (name === "div" || name === "span") {
      return PLAIN;
    }
    return result;
  }

  function treeConvertible(el) {
    let result = tagConvertible(el);
    for (const child of el.children) {
      result = Math.max(result, treeConvertible(child));
    }
    return result;
  }

  /** The format Thunderbird would send this HTML in: FORMAT.PLAIN, HTML or BOTH. */
  function sendFormat(draftFormat, html, parseHtml) {
    if ([FORMAT.PLAIN, FORMAT.HTML, FORMAT.BOTH].includes(draftFormat)) {
      return draftFormat;
    }
    try {
      return treeConvertible(parseHtml(html).documentElement) === PLAIN ? FORMAT.PLAIN : FORMAT.BOTH;
    } catch (e) {
      return FORMAT.BOTH;
    }
  }

  function wrap76(text) {
    return text.replace(/.{1,76}/g, line => line + CRLF);
  }

  /** A text/plain part (headers and body) for this HTML, as Thunderbird writes it. */
  async function plainPart(html, toPlainText) {
    const text = toUtf8(String(await toPlainText(html)).replace(/\r?\n/g, CRLF) + CRLF);
    let encoding = "7bit";
    let body = text;
    if (text.split(CRLF).some(line => line.length > MAX_LINE)) {
      encoding = "base64";
      body = wrap76(btoa(text));
    } else if (/[\x80-\xff]/.test(text)) {
      encoding = "8bit";
    }
    return `Content-Type: text/plain; charset=UTF-8; format=flowed${CRLF}Content-Transfer-Encoding: ${encoding}${CRLF}${CRLF}${body}`;
  }

  function alternative(boundary, plain, html) {
    return `--${boundary}${CRLF}${plain}${CRLF}--${boundary}${CRLF}${html}${CRLF}--${boundary}--`;
  }

  // ------------------------------------------------------------------------
  // The whole message

  function draftInfo(value) {
    const info = {};
    for (const [, key, val] of value.matchAll(/([\w-]+)=([^;\s]*)/g)) {
      info[key.toLowerCase()] = val;
    }
    return info;
  }

  /** X-Enigmail-Draft-Status "N" + encrypt + sign + technology + attach key + encrypt subject. */
  function draftSecurity(value) {
    if (!/^N\d{3,}/.test(value)) {
      return null;
    }
    return { encrypt: Number(value[1]), sign: Number(value[2]), attachKey: Number(value[4] ?? 2) };
  }

  /**
   * Whether the compose window would sign or encrypt this email, or attach
   * your public key: the email's own choices (X-Enigmail-Draft-Status: 0 no,
   * 1 automatic, 2 yes; for the key 0 no, 1 yes, 2 automatic), otherwise the
   * identity's defaults, as Thunderbird's compose window decides them.
   * `identity`: { endToEnd, signMail, encryptionPolicy, autoEncrypt, attachPgpKey }.
   */
  function signsOrEncrypts(security, identity) {
    if (!identity.endToEnd) {
      return false; // No OpenPGP key or S/MIME certificate: nothing to do it with.
    }
    const encrypt = security?.encrypt ?? 1;
    const sign = security?.sign ?? 1;
    const attachKey = security?.attachKey ?? 2;
    // With automatic encryption on, it encrypts whenever it has every key.
    const encrypts = encrypt === 2 || (encrypt === 1 && (identity.autoEncrypt || identity.encryptionPolicy > 0));
    const signs = sign === 2 || (sign === 1 && (encrypts || identity.signMail));
    const attaches = attachKey === 1 || (attachKey === 2 && signs && identity.attachPgpKey);
    return encrypts || signs || attaches;
  }

  /** Why this email must be sent from a compose window, or null. */
  function composeOnly(text, fields, security) {
    if (get(fields, "newsgroups")) {
      return "it is posted to a newsgroup";
    }
    if (/^x-mozilla-cloud-part:/im.test(text)) {
      return "it has a FileLink attachment";
    }
    const type = typeOf(fields).type;
    if (["multipart/signed", "multipart/encrypted", "application/pkcs7-mime", "application/x-pkcs7-mime"].includes(type)) {
      return "it is signed or encrypted";
    }
    return null;
  }

  /**
   * Put the plain text version in, the way the Send Format asks. Returns the
   * new top-level content fields and body, or null if nothing changes.
   * Throws (with a reason) if only a compose window can do it.
   */
  async function applySendFormat(top, format, parseHtml, toPlainText) {
    const contentFields = top.fields.filter(f => f.name === "content-type" || f.name === "content-transfer-encoding");
    const { type, params } = typeOf(top.fields);

    // The part that holds the text: the message itself, or the first part of
    // a multipart/mixed (the rest are attachments).
    let target = top;
    let range = null;
    if (type === "multipart/mixed" && params.boundary) {
      [range] = partRanges(top.body, params.boundary);
      if (!range) {
        return null;
      }
      target = splitPart(top.body.slice(range[0], range[1]));
    }
    const html = htmlOf(target);
    if (html === null) {
      return null; // Plain text already, or already has a plain text version.
    }
    const chosen = sendFormat(format, html, parseHtml);
    if (chosen === FORMAT.HTML) {
      return null;
    }
    if (chosen === FORMAT.PLAIN && typeOf(target.fields).type !== "text/html") {
      throw new Error("it has pictures in the text but is to be sent as plain text only");
    }
    const plain = await plainPart(html, toPlainText);
    const boundary = randomBoundary();

    if (!range) {
      if (chosen === FORMAT.PLAIN) {
        const { fields, body } = splitPart(plain);
        return { fields, body };
      }
      const original = contentFields.map(f => f.raw).join(CRLF) + CRLF + CRLF + top.body;
      return {
        fields: parseFields(`Content-Type: multipart/alternative;${CRLF} boundary="${boundary}"`),
        body: `This is a multi-part message in MIME format.${CRLF}${alternative(boundary, plain, original)}${CRLF}`,
      };
    }
    const part = top.body.slice(range[0], range[1]);
    const replacement =
      chosen === FORMAT.PLAIN
        ? plain
        : `Content-Type: multipart/alternative;${CRLF} boundary="${boundary}"${CRLF}${CRLF}${alternative(boundary, plain, part)}`;
    return { fields: contentFields, body: top.body.slice(0, range[0]) + replacement + top.body.slice(range[1]) };
  }

  /**
   * Turn a scheduled draft (bytes, as stored) into the email to send.
   *
   * options:
   *   now          time for the Date header (ms)
   *   uuid         for the new Message-ID
   *   parseHtml    html → Document (DOMParser)
   *   toPlainText  async html → plain text (Thunderbird's converter)
   *
   * Returns { composeOnly: reason } if a compose window must send it, or
   *   { message, envelope: { from, to, cc, bcc, fcc, messageId, requestDSN, draftInfo },
   *     identityKey, security }
   */
  async function prepare(raw, { now = Date.now(), uuid, parseHtml, toPlainText }) {
    // Thunderbird stores messages with CRLF line ends; make sure.
    const text = (typeof raw === "string" ? raw : bytesToBinary(raw)).replace(/\r?\n/g, CRLF);
    const top = splitPart(text);
    const info = draftInfo(get(top.fields, "x-mozilla-draft-info"));
    const security = draftSecurity(get(top.fields, "x-enigmail-draft-status"));
    const reason = composeOnly(text, top.fields, security);
    if (reason) {
      return { composeOnly: reason };
    }

    let content;
    try {
      content = await applySendFormat(top, Number(info.deliveryformat ?? FORMAT.AUTO), parseHtml, toPlainText);
    } catch (e) {
      return { composeOnly: e.message };
    }

    const from = get(top.fields, "from");
    const to = get(top.fields, "to");
    const cc = get(top.fields, "cc");
    const oldId = get(top.fields, "message-id");
    const domain = /@([^>\s]+)>?\s*$/.exec(oldId)?.[1] ?? /@([^>\s]+)>?\s*$/.exec(from)?.[1] ?? "schedule-send.invalid";
    const messageId = `<${uuid}@${domain}>`;

    const kept = top.fields
      .filter(f => !DROPPED.has(f.name) && !(content && (f.name === "content-type" || f.name === "content-transfer-encoding")))
      // Thunderbird only removes a header spelled "Bcc" from what it delivers.
      .map(f => (f.name === "bcc" ? "Bcc:" + f.raw.slice(f.raw.indexOf(":") + 1) : f.raw));
    const added = [];
    if (!to && !cc) {
      added.push("To: undisclosed-recipients: ;");
    }
    // receipt = the receipt header type + 1: 1 Disposition-Notification-To,
    // 2 Return-Receipt-To, 3 both.
    const receipt = Number(info.receipt ?? 0);
    if (receipt && from) {
      if (receipt !== 2) {
        added.push(`Disposition-Notification-To: ${from}`);
      }
      if (receipt !== 1) {
        added.push(`Return-Receipt-To: ${from}`);
      }
    }
    const head = [
      `Message-ID: ${messageId}`,
      `Date: ${mailDate(now)}`,
      ...kept,
      ...added,
      ...(content ? content.fields.map(f => f.raw) : []),
    ].join(CRLF);

    return {
      message: head + CRLF + CRLF + (content ? content.body : top.body),
      envelope: {
        from: fromUtf8(from),
        to: fromUtf8(to),
        cc: fromUtf8(cc),
        bcc: fromUtf8(get(top.fields, "bcc")),
        fcc: get(top.fields, "fcc"),
        messageId,
        requestDSN: info.dsn === "1",
        draftInfo: get(top.fields, "x-mozilla-draft-info"),
      },
      identityKey: get(top.fields, "x-identity-key") || null,
      security,
    };
  }

  return { prepare, signsOrEncrypts, mailDate, bytesToBinary, binaryToBytes, sendFormat, FORMAT };
})();

if (typeof module !== "undefined") {
  module.exports = ScheduleOutgoing;
}
