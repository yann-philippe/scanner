[Version française](README.md)

# Scanner

Web document scanning application built with PHP and JavaScript, installable as a PWA.

Version 5.6.0

## Features

This list is based on the components present in the repository.

- Installable web interface (manifest, service worker and icons provided).
- Document corner detection with an ONNX model (DocCornerNet), run in the browser through ONNX Runtime Web.
- Page dewarping with the UVDoc model.
- Image processing with OpenCV.js, in a dedicated worker.
- Page orientation detection.
- Optical character recognition with Tesseract, with French and English language data included.
- Client-side PDF reading and writing (`pdfreader.js`, `pdfwriter.js`).
- QR code generation.
- PHP server side: API, storage, encryption, TOTP-style two-factor authentication, cloud module and OAuth.
- Libraries and models are bundled in `scan/vendor/`, with no dependency loaded from a CDN.

## Installation

This is a web application to be hosted on a PHP server with Apache (`.htaccess` and `.user.ini` files are provided).

1. Copy the `scan/` folder to your server, at the location of your choice.
2. Replace the values listed in the Configuration section.
3. Make sure PHP can write to `scan/private/data/` and `scan/OUTPUT/`.
4. Serve the site over HTTPS: browsers require it for camera access and service workers.

See `GUIDE_INSTALLATION.md` for the detailed procedure (in French).

## Usage

Open the address of the `scan/` folder on your server in a browser (for example `https://your-domain/scan/`). The application can then be added to the home screen from the browser, thanks to the PWA manifest.

Access is controlled by the server configuration (a password whose hash is set in `config.php`).

## Configuration

The following values must be replaced in `scan/private/config.php`:

| Value | Purpose |
|---|---|
| `VOTRE_APP_SECRET` | Application secret |
| `VOTRE_ENC_KEY` | Encryption key |
| `VOTRE_PASSWORD_HASH` | Hash of the access password |
| `VOTRE_APP_KEY` | Application key |

Never publish your real values in a public repository. The `private/` folder is protected by an `.htaccess` file: check that it is not reachable from the outside.

## Project structure

```
GUIDE_INSTALLATION.md   Installation guide
scan/
  index.php             Main page
  api.php, oauth.php    Server entry points
  lib/                  PHP code (bootstrap, storage, crypto, TOTP, cloud)
  assets/               CSS, JavaScript, workers (OpenCV, OCR, orientation, UVDoc, ML), icons
  vendor/               Bundled libraries and models
  private/              Configuration and data (no web access)
  OUTPUT/               Output folder
  manifest.webmanifest, sw.js   PWA
```

## License

MIT. Third-party components in `scan/vendor/` keep their own licenses, provided in each subfolder.

## Author

Yann PHILIPPE - FLOWIM
