# Large Download for Paseo

[日本語](README.ja.md)

Download folders as ZIP archives and files larger than 64 MB over your existing Paseo connection. No additional service or public link is required.

![A paused transfer in Paseo](assets/download-en.png)

## Install

Enable plugins in Paseo 0.22.4 or later, then run

```sh
paseo plugin install github:akikuno/paseo-large-download
```

Allow Large Download in the app. Open **Large Download** from the Command Center or right-click a file in Explorer and choose **Download**. For folders, right-click and choose **Download as ZIP** or use **Large Download → Folders**. Hidden files are included.

[Usage, storage and limits](OVERVIEW.md) · [MIT license](LICENSE)

## Verification

The Paseo web build was tested against a Windows host with large files, concurrent downloads, reload recovery and SHA-256 comparisons. macOS, Linux and mobile devices have not been verified on hardware.

Use Node.js 22.18 or later. Run `npm ci --ignore-scripts`, `npm run typecheck` and `npm test`.
