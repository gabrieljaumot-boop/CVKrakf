# Third-party libraries (self-hosted)

These open-source libraries are served from yourcvy.com itself, so visitors' browsers
never contact a third-party CDN. They are only downloaded when someone uploads or
downloads a CV. Files are byte-identical to the cdnjs releases (SHA-512 verified on
2026-10-02 against the published SRI hashes).

| Library | Version | Licence | Used for |
|---|---|---|---|
| pdf.js (Mozilla) | 3.11.174 | Apache-2.0 | Reading text from uploaded PDF CVs |
| mammoth.js | 1.13.0 | BSD-2-Clause | Reading text from uploaded Word (.docx) CVs |
| html2canvas | 1.4.1 | MIT | Rendering the CV design for the PDF download |
| jsPDF | 4.2.1 | MIT | Creating the PDF file (with a selectable text layer) |

To upgrade one, add a new versioned folder (e.g. `jspdf-4.3.0/`), update the path and
the `integrity` hash in `assets/js/app.js` / `assets/js/cv-pdf.js`, and delete the old folder.
