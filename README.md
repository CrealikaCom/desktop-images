# Crealika Desktop Images

Image generation on your own computer, as a Crealika Desktop service. Describe a picture, pick a
model, a mode, a format and optionally a seed; the image is drawn by the shared
[stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) engine and saved in
`<home>/output/images`. Signed in with Crealika ID, you can also send an image to your Crealika
media library.

## Models

| Model | Files | Turbo mode |
| --- | --- | --- |
| [Z-Image](https://huggingface.co/Tongyi-MAI/Z-Image) | Z-Image Q4_K_M, Qwen3-4B Instruct Q4_K_M, FLUX.1 VAE: 7.3 GB | [Z-Image-Fun-Lora-Distill](https://huggingface.co/alibaba-pai/Z-Image-Fun-Lora-Distill), 8 steps |
| [MOSS-Image SFT](https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT) | MOSS-Image SFT Q4_K, Qwen3.5-9B Q4_K_M, its tokenizer, FLUX.2 VAE: 10.6 GB | [MOSS-Image-SFT-8-steps-dmd](https://huggingface.co/lodestones/MOSS-Image-SFT-8-steps-dmd), 8 steps |

All of them are licensed under Apache-2.0 by their authors. They are not part of this repository:
`models.json` pins each file (Hugging Face revision, size and SHA-256), and the service downloads
a model when you ask for it. Turbo adds the speed-up LoRA and uses 8 steps without
classifier-free guidance; Quality runs the base model with more steps.

Files go to the engine's own folder, `<home>/models/sd/` (`diffusion_models/`, `text_encoders/`,
`tokenizers/`, `vae/`, `loras/`), so other services and the sd-server web UI see them too. A
download resumes where it stopped; a file is used only after its SHA-256 matched. The check is
remembered in `<home>/data/images/models-verified.json` together with the file size and time, so
files are not hashed again on every start.

## How it works

The manifest lists `"engines": ["sd"]`, so installing Images installs stable-diffusion.cpp too.
The backend asks the host for the engine (`acquireEngine`), keeps its address and key and never
passes the key to the page. Each generation is a job of the native sd-server API
(`POST /sdcpp/v1/img_gen` with the recipe, the component files and the LoRA), followed until it is
done; the page shows the stage and the sampling step, and can cancel it. One image at a time.

Every image is a PNG with a JSON file next to it: prompt, model, mode, size, seed, steps, time and,
once sent, the media library asset id. The media library gets the PNG with the same details as
metadata, through its public address with an access token issued for it.

## Layout

```
crealika-service.json   manifest: id, version, runtime, entry, engines
models.json             model files and generation settings of each model and mode
server.js               service HTTP server: page and /api/...
src/models.js           which files are on disk, downloading and checking them
src/generator.js        generation through sd-server, the output files
src/media.js            sending an image to the media library
lib/crealika-service.js Crealika Desktop service glue (same as in the template service)
vendor/crealika-ui-core copy of Crealika UI core (scripts/sync-ui-core.js)
public/                 service page
test/                   unit tests and the service started with a fake host, engine and media library
scripts/                Crealika UI core sync, release archive
.github/workflows/      tests, and releases for v<version> tags
```

## Development

Requires Node.js 22.13+, no dependencies.

```bash
npm test
```

Crealika Desktop lists the released version in its built-in catalog. The service is started by
Crealika Desktop; without the `CREALIKA_*` variables it exits right away. To have the launcher
install it from this checkout instead, add to the launcher's
`<home>/config/catalog.json`:

```json
{ "services": [ { "id": "images", "source": { "type": "dir", "path": "/path/to/crealika-desktop-images" } } ] }
```

For development, `CREALIKA_IMAGES_CATALOG` points the service to another `models.json`, and
`CREALIKA_MEDIA_URL` to another media library (it must be one of the session's services).

## Releases

Pushing a tag `v<version>` that matches `version` in `crealika-service.json` and `package.json`
runs the tests and publishes a GitHub release (`.github/workflows/release.yml`) with
`images-<version>.tar.gz`: the files tracked by git under a top folder `images/`, without the ones
marked `export-ignore` in `.gitattributes` (tests, scripts, CI). The release also carries the
archive's sha256 and `catalog-entry.json`, the entry for the launcher's catalog, which pins the
archive by version and sha256. `node scripts/release-archive.js v<version>` builds the same files
into `dist/` locally.

## License

Apache License, Version 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

`vendor/crealika-ui-core/` is a copy of Crealika UI core under the same license, with the Onest
font under the SIL Open Font License. The Crealika name and the logo files in
`vendor/crealika-ui-core/brand/` are not covered by the Apache License; see
[TRADEMARKS.md](TRADEMARKS.md). A fork replaces them.
