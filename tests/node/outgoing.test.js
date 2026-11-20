// Turning a scheduled draft into the email that goes out (shared/outgoing.js).
// Runs in a browser page because the plain-text check needs a real HTML parser.
const { chromium } = require('playwright');
const assert = require('assert');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'shared', 'outgoing.js');
const CRLF = '\r\n';
let n = 0;
const check = (name, cond, detail) => {
  assert.ok(cond, `${name}${detail === undefined ? '' : `  [${typeof detail === 'string' ? detail : JSON.stringify(detail)}]`}`);
  n++;
};

/** A draft as Thunderbird 140 saves it (local folder copy, with X-Mozilla-Status). */
function draft({ headers = [], type = 'text/html; charset=UTF-8', cte = '7bit', body, format = 0, receipt = 0, dsn = 0 }) {
  return [
    'X-Mozilla-Status: 0008',
    'X-Mozilla-Status2: 00000000',
    'Message-ID: <0a1b2c3d-draft@example.com>',
    'Date: Fri, 20 Nov 2026 10:17:17 +0000',
    'MIME-Version: 1.0',
    'User-Agent: Mozilla Thunderbird',
    'Subject: Hello',
    'To: Ana <ana@example.org>,',
    ' bob@example.org',
    'From: Test User <test@example.com>',
    ...headers,
    `X-Mozilla-Draft-Info: internal/draft; vcard=0; receipt=${receipt}; DSN=${dsn}; uuencode=0;`,
    ` attachmentreminder=0; deliveryformat=${format}`,
    'X-Identity-Key: id2',
    'Fcc: mailbox://test@localhost/Sent',
    'X-Schedule-Send-At: 2026-11-20T10:00:00.000Z',
    `Content-Type: ${type}`,
    ...(cte ? [`Content-Transfer-Encoding: ${cte}`] : []),
    '',
    body,
  ].join(CRLF);
}

const html = inner => `<!DOCTYPE html>${CRLF}<html>${CRLF}  <head>${CRLF}    <meta http-equiv="content-type" content="text/html; charset=UTF-8">${CRLF}  </head>${CRLF}  <body>${CRLF}    ${inner}${CRLF}  </body>${CRLF}</html>${CRLF}`;

// ---- a tiny MIME reader for the checks
function split(text) {
  const end = text.indexOf(CRLF + CRLF);
  const head = end < 0 ? text : text.slice(0, end);
  const fields = {};
  const order = [];
  for (const line of head.split(CRLF)) {
    if (/^[ \t]/.test(line)) {
      fields[order[order.length - 1]] += line;
    } else if (line) {
      const name = line.slice(0, line.indexOf(':')).toLowerCase();
      order.push(name);
      fields[name] = (fields[name] ? fields[name] + '\n' : '') + line.slice(line.indexOf(':') + 1).trim();
    }
  }
  return { fields, order, body: end < 0 ? '' : text.slice(end + 4) };
}
function tree(text) {
  const { fields, body } = split(text);
  const type = (fields['content-type'] || 'text/plain').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('multipart/')) {
    return { type, fields, body };
  }
  const boundary = /boundary="?([^";]+)"?/i.exec(fields['content-type'])[1];
  const pieces = body.split(`--${boundary}`);
  const parts = pieces.slice(1, -1).map(p => tree(p.replace(/^\r\n/, '').replace(/\r\n$/, '')));
  return { type, fields, parts, preamble: pieces[0], closed: pieces[pieces.length - 1].startsWith('--') };
}
const shape = t => (t.parts ? [t.type, ...t.parts.map(shape)] : t.type);

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto('about:blank');
  await page.addScriptTag({ path: SCRIPT });

  /** Runs prepare() in the page. The plain-text converter is a stand-in that records what it gets. */
  const prepare = (raw, now = Date.UTC(2026, 10, 21, 9, 30, 5)) =>
    page.evaluate(async ([raw, now]) => {
      const seen = [];
      const out = await ScheduleOutgoing.prepare(raw, {
        now,
        uuid: 'new-uuid',
        parseHtml: h => new DOMParser().parseFromString(h, 'text/html'),
        toPlainText: async h => {
          seen.push(h);
          return new DOMParser().parseFromString(h, 'text/html').body.textContent.trim().replace(/\s+/g, ' ');
        },
      });
      return { ...out, seen };
    }, [raw, now]);

  // -------------------------------------------------------------- headers
  {
    const out = await prepare(draft({ body: html('<p>Just text</p>') }));
    const { fields, order } = split(out.message);
    check('fresh Message-ID, same domain', fields['message-id'] === '<new-uuid@example.com>', fields['message-id']);
    check('fresh Date', /^\w{3}, 2\d Nov 2026 \d\d:\d\d:05 [+-]\d{4}$/.test(fields.date), fields.date);
    check('only one Date and Message-ID', order.filter(h => h === 'date').length === 1 && order.filter(h => h === 'message-id').length === 1, order);
    for (const h of ['x-mozilla-status', 'x-mozilla-status2', 'x-mozilla-draft-info', 'x-identity-key', 'fcc', 'x-schedule-send-at']) {
      check(`no ${h} header`, !(h in fields), order);
    }
    check('subject, From, To kept', fields.subject === 'Hello' && fields.from === 'Test User <test@example.com>' && fields.to.includes('bob@example.org'), fields);
    check('envelope: unfolded To', out.envelope.to === 'Ana <ana@example.org>, bob@example.org', out.envelope.to);
    check('envelope: From, Fcc, Message-ID', out.envelope.from === 'Test User <test@example.com>' && out.envelope.fcc === 'mailbox://test@localhost/Sent' && out.envelope.messageId === '<new-uuid@example.com>', out.envelope);
    check('identity from X-Identity-Key', out.identityKey === 'id2', out.identityKey);
    check('no receipt, no DSN by default', !('disposition-notification-to' in fields) && !('return-receipt-to' in fields) && out.envelope.requestDSN === false, fields);
    check('draft info kept for the Outbox', out.envelope.draftInfo.includes('deliveryformat=0'), out.envelope.draftInfo);
    check('all line ends are CRLF', !/[^\r]\n/.test(out.message));
  }

  // -------------------------------------------------------------- Send Format
  {
    const out = await prepare(draft({ body: html('<p>Just text</p>') }));
    const t = tree(out.message);
    check('unformatted HTML goes out as plain text only', t.type === 'text/plain' && /format=flowed/.test(t.fields['content-type']), t.fields);
    check('plain text body', t.body === 'Just text' + CRLF, JSON.stringify(t.body));
    check('the converter got the HTML', out.seen.length === 1 && out.seen[0].includes('<p>Just text</p>'));
  }
  {
    const out = await prepare(draft({ body: html('<p>Hello <b>bold</b></p>') }));
    const t = tree(out.message);
    check('formatted HTML: plain text + HTML', JSON.stringify(shape(t)) === JSON.stringify(['multipart/alternative', 'text/plain', 'text/html']), shape(t));
    check('preamble like Thunderbird', t.preamble.startsWith('This is a multi-part message in MIME format.'), t.preamble);
    check('closing boundary', t.closed);
    check('HTML part keeps its encoding header', t.parts[1].fields['content-transfer-encoding'] === '7bit' && t.parts[1].body.includes('<b>bold</b>'), t.parts[1].fields);
    check('no encoding header on the multipart itself', !('content-transfer-encoding' in t.fields), t.fields);
    check('plain part', t.parts[0].body.startsWith('Hello bold') && t.parts[0].fields['content-transfer-encoding'] === '7bit', t.parts[0]);
  }
  {
    const out = await prepare(draft({ body: html('<p>Hello <b>bold</b></p>'), format: 2 }));
    check('Send Format "HTML only" keeps the HTML as is', tree(out.message).type === 'text/html' && out.seen.length === 0);
  }
  {
    const out = await prepare(draft({ body: html('<p>Hello <b>bold</b></p>'), format: 1 }));
    check('Send Format "plain text only" sends plain text', tree(out.message).type === 'text/plain');
  }
  {
    const out = await prepare(draft({ body: html('<p>Just text</p>'), format: 3 }));
    check('Send Format "both" always adds the plain text version', tree(out.message).type === 'multipart/alternative');
  }
  {
    const raw = draft({ type: 'text/plain; charset=UTF-8; format=flowed', body: 'Plain draft' + CRLF });
    const out = await prepare(raw);
    check('a plain text draft goes out unchanged', tree(out.message).type === 'text/plain' && tree(out.message).body === 'Plain draft' + CRLF && out.seen.length === 0);
  }

  // Thunderbird's rules (nsMsgCompose::TagConvertible) for "can go out as plain text".
  const rules = {
    '<p>a</p><br><div>b</div><span>c</span>': 1,
    '<a href="https://x.org">https://x.org</a>': 1,
    '<a href="https://x.org">link</a>': 3,
    '<p>a <b>b</b></p>': 3,
    '<p style="color:red">a</p>': 3,
    '<div class="moz-signature">-- <br>Me</div>': 1,
    '<div class="sig">Me</div>': 3,
    '<p id="x">a</p>': 3,
    '<p title="t">a</p>': 3,
    '<p align="center">a</p>': 3,
    '<ul><li>a</li></ul>': 3,
    '<blockquote type="cite">q</blockquote>': 1,
    '<blockquote>q</blockquote>': 3,
    '<font face="monospace">m</font>': 1,
    '<font size="4">m</font>': 3,
    '<font face="Arial">m</font>': 3,
    '<img src="cid:x">': 3,
    '<tt>t</tt><pre>p</pre>': 3,
  };
  for (const [inner, want] of Object.entries(rules)) {
    const got = await page.evaluate(h => ScheduleOutgoing.sendFormat(0, h, x => new DOMParser().parseFromString(x, 'text/html')), html(inner));
    check(`send format of ${inner}`, got === want, got);
  }
  for (const [body, want] of [['<body bgcolor="#FFFFFF" text="#000000">', 1], ['<body bgcolor="#eeeeee">', 3], ['<body dir="rtl">', 3]]) {
    const got = await page.evaluate(h => ScheduleOutgoing.sendFormat(0, h, x => new DOMParser().parseFromString(x, 'text/html')), `<html><head></head>${body}<p>a</p></body></html>`);
    check(`send format with ${body}`, got === want, got);
  }

  // -------------------------------------------------------------- encodings
  {
    const qp = draft({ cte: 'quoted-printable', type: 'text/html; charset=ISO-8859-1', body: '<p>Gr=FC=DFe, <b>fett</b> und ein sehr langer Satz, der mit einem weichen Zeilenumbru=\r\nch weitergeht</p>' + CRLF });
    const out = await prepare(qp);
    check('quoted-printable ISO-8859-1 HTML is decoded for the plain version', out.seen[0].includes('Grüße') && out.seen[0].includes('Zeilenumbruch'), out.seen[0]);
    const t = tree(out.message);
    check('non-ASCII plain text goes out as 8bit UTF-8', t.parts[0].fields['content-transfer-encoding'] === '8bit' && /charset=UTF-8/.test(t.parts[0].fields['content-type']), t.parts[0].fields);
    const bytes = t.parts[0].body;
    check('plain text is UTF-8', bytes.includes('Gr\xc3\xbc\xc3\x9fe'), JSON.stringify(bytes.slice(0, 20)));
    check('HTML part keeps its original encoding', t.parts[1].fields['content-transfer-encoding'] === 'quoted-printable' && t.parts[1].body.includes('Gr=FC=DFe'));
  }
  {
    const b64 = Buffer.from(html('<p>Base <i>64</i></p>')).toString('base64').replace(/.{76}/g, '$&\r\n');
    const out = await prepare(draft({ cte: 'base64', body: b64 + CRLF }));
    check('base64 HTML is decoded for the plain version', out.seen[0].includes('<i>64</i>'), out.seen[0]);
  }
  {
    const long = 'x'.repeat(1200);
    const out = await prepare(draft({ body: html(`<p>${long} <b>b</b></p>`) }));
    const plain = tree(out.message).parts[0];
    check('a plain text line over 990 characters goes out base64', plain.fields['content-transfer-encoding'] === 'base64' && Buffer.from(plain.body, 'base64').toString().includes(long));
  }
  {
    const lf = draft({ body: html('<p>a <b>b</b></p>') }).replace(/\r\n/g, '\n');
    const out = await prepare(lf);
    check('LF-only input comes out with CRLF', !/[^\r]\n/.test(out.message) && tree(out.message).type === 'multipart/alternative');
  }

  // -------------------------------------------------------------- attachments and pictures
  const B = '------------mixedBoundary000000000000';
  const R = '------------relatedBoundary0000000000';
  const attachment = [
    `--${B}`,
    'Content-Type: application/pdf; name="a.pdf"',
    'Content-Disposition: attachment; filename="a.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQKJcfsj6IK',
    '',
    `--${B}--`,
    '',
  ].join(CRLF);
  const htmlPart = inner => ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: 7bit', '', html(inner)].join(CRLF);
  const related = inner => [
    `Content-Type: multipart/related;${CRLF} boundary="${R}"`,
    '',
    `--${R}`,
    htmlPart(inner),
    `--${R}`,
    'Content-Type: image/png; name="p.png"',
    'Content-Disposition: inline; filename="p.png"',
    'Content-Id: <part1.x@example.com>',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '',
    `--${R}--`,
  ].join(CRLF);
  {
    const body = ['This is a multi-part message in MIME format.', `--${B}`, htmlPart('<p>See <b>attached</b></p>'), attachment].join(CRLF);
    const out = await prepare(draft({ type: `multipart/mixed; boundary="${B}"`, cte: null, body }));
    const t = tree(out.message);
    check('HTML + attachment: plain version next to the HTML, attachment untouched',
      JSON.stringify(shape(t)) === JSON.stringify(['multipart/mixed', ['multipart/alternative', 'text/plain', 'text/html'], 'application/pdf']), shape(t));
    check('attachment bytes unchanged', t.parts[1].body.trim() === 'JVBERi0xLjQKJcfsj6IK', t.parts[1].body);
    check('the multipart/mixed keeps its boundary', t.fields['content-type'].includes(B));
  }
  {
    const body = ['This is a multi-part message in MIME format.', `--${B}`, related('<p>Pic: <img src="cid:part1.x@example.com"></p>'), attachment].join(CRLF);
    const out = await prepare(draft({ type: `multipart/mixed; boundary="${B}"`, cte: null, body }));
    check('HTML with a picture + attachment',
      JSON.stringify(shape(tree(out.message))) === JSON.stringify(['multipart/mixed', ['multipart/alternative', 'text/plain', ['multipart/related', 'text/html', 'image/png']], 'application/pdf']),
      shape(tree(out.message)));
  }
  {
    const out = await prepare(draft({ type: `multipart/related;${CRLF} boundary="${R}"`, cte: null, body: related('<p>Pic: <img src="cid:part1.x@example.com"></p>').split(CRLF + CRLF).slice(1).join(CRLF + CRLF) }));
    check('HTML with a picture, no attachment',
      JSON.stringify(shape(tree(out.message))) === JSON.stringify(['multipart/alternative', 'text/plain', ['multipart/related', 'text/html', 'image/png']]), shape(tree(out.message)));
  }
  {
    const out = await prepare(draft({ type: `multipart/related;${CRLF} boundary="${R}"`, cte: null, format: 1, body: related('<p>x</p>').split(CRLF + CRLF).slice(1).join(CRLF + CRLF) }));
    check('plain text only with pictures: left to the compose window', /plain text only/.test(out.composeOnly || ''), out.composeOnly);
  }

  // -------------------------------------------------------------- recipients, receipts
  {
    const raw = draft({ body: html('<p>x</p>'), headers: ['Bcc: secret@example.org'] }).replace('To: Ana <ana@example.org>,\r\n bob@example.org\r\n', '');
    const out = await prepare(raw);
    const { fields } = split(out.message);
    check('Bcc only: To says undisclosed-recipients', fields.to === 'undisclosed-recipients: ;', fields.to);
    check('Bcc only: envelope has no To, has the Bcc', out.envelope.to === '' && out.envelope.bcc === 'secret@example.org', out.envelope);
    check('Bcc header kept for the Sent copy', fields.bcc === 'secret@example.org');
  }
  {
    const out = await prepare(draft({ body: html('<p>x</p>'), headers: ['bcc: lower@example.org'] }));
    check('Bcc header spelled "Bcc" (Thunderbird strips only that spelling)', /\r\nBcc: lower@example\.org\r\n/.test(out.message));
  }
  for (const [receipt, dnt, rrt] of [[1, true, false], [2, false, true], [3, true, true]]) {
    const { fields } = split((await prepare(draft({ body: html('<p>x</p>'), receipt }))).message);
    check(`receipt=${receipt}: Disposition-Notification-To ${dnt}, Return-Receipt-To ${rrt}`,
      ('disposition-notification-to' in fields) === dnt && ('return-receipt-to' in fields) === rrt &&
      (!dnt || fields['disposition-notification-to'] === 'Test User <test@example.com>'), fields);
  }
  check('DSN requested', (await prepare(draft({ body: html('<p>x</p>'), dsn: 1 }))).envelope.requestDSN === true);
  {
    const out = await prepare(draft({ body: html('<p>x</p>'), headers: ['From: =?UTF-8?B?w4Rnb24=?= <agon@example.com>'] }).replace('From: Test User <test@example.com>\r\n', ''));
    check('encoded From stays encoded in the header, envelope gets it as is', split(out.message).fields.from === '=?UTF-8?B?w4Rnb24=?= <agon@example.com>' && out.envelope.from.includes('agon@example.com'));
  }

  // -------------------------------------------------------------- compose window only
  for (const [what, raw] of [
    ['newsgroups', draft({ body: html('<p>x</p>'), headers: ['Newsgroups: comp.test'] })],
    ['FileLink', draft({ type: `multipart/mixed; boundary="${B}"`, cte: null, body: [`--${B}`, htmlPart('<p>x</p>'), `--${B}`, 'Content-Type: text/plain', 'X-Mozilla-Cloud-Part: cloudFile; url=https://x', '', 'link', `--${B}--`].join(CRLF) })],
    ['signed', draft({ type: 'multipart/signed; protocol="application/pgp-signature"; boundary="s"', cte: null, body: '--s\r\n\r\nx\r\n--s--' })],
    ['S/MIME encrypted', draft({ type: 'application/pkcs7-mime; smime-type=enveloped-data', cte: 'base64', body: 'AAAA' })],
  ]) {
    const out = await prepare(raw);
    check(`${what}: left to the compose window`, typeof out.composeOnly === 'string' && !out.message, out.composeOnly);
  }
  {
    const out = await prepare(draft({ body: html('<p>x</p>'), headers: ['X-Enigmail-Draft-Status: N12222'] }));
    check('OpenPGP draft status read', JSON.stringify(out.security) === JSON.stringify({ encrypt: 1, sign: 2, attachKey: 2 }), out.security);
    check('X-Enigmail-Draft-Status not sent', !/X-Enigmail/i.test(out.message));
  }

  // Signing / encrypting decisions, as the compose window makes them.
  const pgp = { endToEnd: true, signMail: false, encryptionPolicy: 0, autoEncrypt: false, attachPgpKey: false };
  const sec = s => ({ encrypt: Number(s[1]), sign: Number(s[2]), attachKey: Number(s[4]) });
  const cases = [
    ['no OpenPGP/S/MIME: never', null, { endToEnd: false, signMail: true, encryptionPolicy: 2 }, false],
    ['set up, nothing by default', null, pgp, false],
    ['sign by default', null, { ...pgp, signMail: true }, true],
    ['require encryption', null, { ...pgp, encryptionPolicy: 2 }, true],
    ['automatic encryption', null, { ...pgp, autoEncrypt: true }, true],
    ['this email: encrypt', sec('N21222'), pgp, true],
    ['this email: sign', sec('N12222'), pgp, true],
    ['this email: attach my key', sec('N11212'), pgp, true],
    ['this email: no signing, though signing by default', sec('N10222'), { ...pgp, signMail: true }, false],
    ['this email: no encryption, though required by default', sec('N01222'), { ...pgp, encryptionPolicy: 2 }, false],
    ['key attached only when signing', null, { ...pgp, attachPgpKey: true }, false],
    ['key attached when signing by default', null, { ...pgp, attachPgpKey: true, signMail: true }, true],
  ];
  for (const [name, security, identity, want] of cases) {
    const got = await page.evaluate(([s, i]) => ScheduleOutgoing.signsOrEncrypts(s, i), [security, identity]);
    check(`signs or encrypts: ${name}`, got === want, got);
  }

  await browser.close();
  console.log(`all ${n} checks passed`);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
