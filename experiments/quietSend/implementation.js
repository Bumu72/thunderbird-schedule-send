/* Schedule Send – the privileged part ("Experiment API").
 *
 * Add-ons can only send an email by opening it in a compose window, and
 * Thunderbird brings that window to the front. This sends a scheduled email
 * without any window, the way Thunderbird sends the emails in its Outbox
 * ("Send Unsent Messages"): Thunderbird's own sender delivers it to the
 * identity's outgoing (SMTP) server and files a copy in Sent. When Thunderbird
 * is offline, it goes into the Outbox instead, like any email sent offline.
 *
 * It sends only the message the add-on hands it (prepared by
 * shared/outgoing.js from the scheduled draft), from the identity it was
 * scheduled with. It reads nothing else.
 */
"use strict";

/* global ChromeUtils, Components, Services, IOUtils, Cc, Ci */
var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
var { ExtensionUtils } = ChromeUtils.importESModule("resource://gre/modules/ExtensionUtils.sys.mjs");
var { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
var { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

var { ExtensionError } = ExtensionUtils;

// If Thunderbird never reports back (it always should), give up after this
// long. The email is then marked as not sent, never sent again by itself.
const NO_ANSWER_MS = 30 * 60 * 1000;

function findIdentity(identityId) {
  return MailServices.accounts.allIdentities.find(identity => identity.key === identityId) ?? null;
}

/** Thunderbird's own error text for a failed send, if it has one. */
function errorText(send, status) {
  try {
    const report = send.sendReport.getProcessReport(Ci.nsIMsgSendReport.process_Current);
    if (report?.message) {
      return report.message;
    }
  } catch (e) {
    // No report: use the code.
  }
  return `error 0x${(status >>> 0).toString(16)}`;
}

async function sendMessage(message, details) {
  const identity = findIdentity(details.identityId);
  if (!identity) {
    throw new ExtensionError("the sender identity no longer exists");
  }
  if (!MailServices.outgoingServer.getServerByIdentity(identity)) {
    throw new ExtensionError(`no outgoing (SMTP) server is set up for ${identity.email}`);
  }

  // Offline: queue it in the Outbox, with the headers the Outbox needs to send
  // it later from the same identity (the compose window adds them too).
  const queue = Services.io.offline;
  let text = message;
  if (queue) {
    text =
      `X-Identity-Key: ${identity.key}\r\n` +
      (details.fcc ? `Fcc: ${details.fcc}\r\n` : "") +
      (details.draftInfo ? `X-Mozilla-Draft-Info: ${details.draftInfo}\r\n` : "") +
      message;
  }

  const file = Services.dirsvc.get("TmpD", Ci.nsIFile);
  file.append("schedule-send.eml");
  file.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  await IOUtils.write(file.path, bytes);

  const fields = Cc["@mozilla.org/messengercompose/composefields;1"].createInstance(Ci.nsIMsgCompFields);
  fields.from = details.from;
  fields.to = details.to ?? "";
  fields.cc = details.cc ?? "";
  fields.bcc = details.bcc ?? "";
  fields.fcc = details.fcc ?? "";
  fields.messageId = details.messageId;
  fields.DSN = Boolean(details.requestDSN);

  const send = Cc["@mozilla.org/messengercompose/send;1"].createInstance(Ci.nsIMsgSend);
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(
    () => reject(new ExtensionError("Thunderbird didn't report whether it was sent. Check your Sent folder")),
    NO_ANSWER_MS
  );
  const listener = {
    QueryInterface: ChromeUtils.generateQI(["nsIMsgSendListener", "nsIMsgCopyServiceListener"]),
    onStartSending() {},
    onSendProgress() {},
    onStatus() {},
    onGetDraftFolderURI() {},
    onTransportSecurityError() {},
    onSendNotPerformed(msgId, status) {
      reject(new ExtensionError(errorText(send, status)));
    },
    onStopSending(msgId, status) {
      if (Components.isSuccessCode(status)) {
        // Delivered. The copy into Sent follows on its own.
        resolve({ mode: "sendNow" });
      } else {
        // Thunderbird fills in its error message right after this call.
        Promise.resolve().then(() => reject(new ExtensionError(errorText(send, status))));
      }
    },
    onStartCopy() {},
    onProgress() {},
    setMessageKey() {},
    getMessageId() {
      return null;
    },
    onStopCopy(status) {
      if (queue) {
        if (Components.isSuccessCode(status)) {
          resolve({ mode: "sendLater" });
        } else {
          reject(new ExtensionError("Thunderbird couldn't put it in the Outbox"));
        }
      }
    },
  };

  try {
    const started = send.sendMessageFile(
      identity,
      null, // account: the identity's
      fields,
      file,
      true, // delete the file when done
      false,
      queue ? Ci.nsIMsgSend.nsMsgQueueForLater : Ci.nsIMsgSend.nsMsgDeliverNow,
      null,
      listener,
      null,
      null
    );
    Promise.resolve(started).catch(e => reject(new ExtensionError(e?.message || String(e))));
  } catch (e) {
    IOUtils.remove(file.path, { ignoreAbsent: true }).catch(() => {});
    reject(new ExtensionError(e?.message || String(e)));
  }
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

this.quietSend = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    return {
      quietSend: {
        async checkIdentity(identityId) {
          const identity = findIdentity(identityId);
          if (!identity) {
            return { found: false };
          }
          return {
            found: true,
            endToEnd: ["openpgp_key_id", "signing_cert_name", "encryption_cert_name"].some(name =>
              identity.getUnicharAttribute(name)
            ),
            signMail: identity.signMail,
            encryptionPolicy: identity.encryptionPolicy,
            autoEncrypt: Services.prefs.getBoolPref("mail.e2ee.auto_enable", false),
            attachPgpKey: identity.attachPgpKey,
          };
        },
        send(message, details) {
          const sending = sendMessage(message, details);
          // Keep the add-on's background page awake until Thunderbird reports
          // back (it may otherwise be suspended during a slow send and miss it).
          if (context.isBackgroundContext) {
            context.extension.emit("background-script-idle-waituntil", { promise: sending, reason: "quietSend" });
          }
          return sending;
        },
      },
    };
  }
};
