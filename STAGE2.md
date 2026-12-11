# Stage 2 plan: Winlink Express HTML form (not implemented)

Goal: choose zones and products in Winlink Express's own form viewer. The form posts the finished FTPmail request straight into a new outgoing message, so nothing needs copying.

## How Winlink HTML forms work

- A form is a pair of files in the Winlink Express `Global Folders\Templates` (or `Standard Templates`) folder: a `.txt` template and an HTML form.
- The `.txt` template sets `Form:` (the HTML file), `To:`, `Subj:`, and the message body using `<var name>` placeholders.
- The HTML form submits fields with `<form method="post" action="http://{FormServer}:{FormPort}">`. Winlink Express fills the template with them and opens a new message.
- Forms run in Winlink's embedded browser. There is no network, and older engines may have limited ES5 support, so the code stays ES5. `mailer.js` already avoids arrow functions, `let`/`const` and template literals.

## Plan

1. **Reuse the generator unchanged.** Inline `src/mailer.js` (pure, ES5, UMD) into the form, and call `ZoneMailer.buildEmails(requests)`.
2. **One message per directory.** A Winlink template makes one message per submit. Two options:
   - (a) The form shows a "next email" stepper. Each submit sends one email (`To`, `Subj`, `Body` hidden fields filled from `buildEmails()[i]`).
   - (b) Generate one template per common directory (zone/fl, raw/fz, hurricane weather, storm).

   Recommend (a). It reuses all the catalog logic.
3. **Template file** `NWS FTPmail.txt`:
   ```
   Form: NWS FTPmail.html
   To: NWS.FTPMail.OPS@noaa.gov
   Subj: <var Subj>
   Msg: <var Body>
   ```
   Check whether Winlink adds anything (a header or form attachment) to `Msg:`. FTPmail needs the body to be exactly the open/cd/get/quit lines. Test with `help` first. If Winlink adds form XML or attachments, use the "plain message" template option, which sends no form attachment.
4. **UI.** Reuse `build.py` to emit `NWS FTPmail.html` from the same SVG and data, with a smaller layout for the Winlink window. Add hidden inputs `Subj` and `Body`, and a Submit button per email card.
5. **Validation.** Run `ZoneMailer.lintBody()` before submit, and block on any problem.
6. **Tests.** Add a Node test that renders the template with sample variables and asserts the exact message body (same expected strings as `tests/mailer.test.js`).
7. **Packaging.** Ship a zip with the `.txt` and `.html` files plus install steps (copy into Templates, restart Winlink Express).

## Open questions to check in Winlink Express

- Does `Msg:` keep LF and CRLF line breaks intact, and does it add a trailing newline? FTPmail tolerates CRLF. Test this.
- What JS engine and version does the form viewer use on current Winlink Express (WebView2 or legacy IE)?
- Is there a size limit on posted form fields? Bodies are small, so this is unlikely to matter.
