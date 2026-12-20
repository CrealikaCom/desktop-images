# Crealika Desktop Images

Image generation on your own computer, as a Crealika Desktop service. Describe a picture, pick a
model, a speed, a quality and a format (or set the LoRA weight, steps, CFG, size and seed
yourself), and if you like start from a picture of your own (image to image); the image is drawn by the shared
[stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) engine and saved in
`<home>/output/images`. Signed in with Crealika ID, you can also send an image to your Crealika
media library.

## Models

| Model | Files | Speed-up LoRA |
| --- | --- | --- |
| [Z-Image](https://huggingface.co/Tongyi-MAI/Z-Image) | Z-Image Q4_K_M, Qwen3-4B Instruct Q4_K_M, FLUX.1 VAE: 7.3 GB | [Z-Image-Fun-Lora-Distill](https://huggingface.co/alibaba-pai/Z-Image-Fun-Lora-Distill), 8 steps |
| [MOSS-Image SFT](https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT) | MOSS-Image SFT Q4_K, Qwen3.5-9B Q4_K_M, its tokenizer, FLUX.2 VAE: 10.6 GB | [MOSS-Image-SFT-8-steps-dmd](https://huggingface.co/lodestones/MOSS-Image-SFT-8-steps-dmd), 8 steps |
| [ERNIE-Image Turbo](https://huggingface.co/baidu/ERNIE-Image-Turbo) | ERNIE-Image Turbo Q4_K_M, Ministral 3 3B Instruct Q4_K_M, FLUX.2 VAE: 7.5 GB | none, a distilled 8-step model |
| [ERNIE-Image](https://huggingface.co/baidu/ERNIE-Image) | ERNIE-Image Q4_K_M, Ministral 3 3B Instruct Q4_K_M, FLUX.2 VAE: 7.5 GB | none |
| [Krea 2 Turbo](https://huggingface.co/krea/Krea-2-Turbo) | Krea 2 Turbo Q4_K_M\*, Qwen3-VL-4B Instruct Q4_K_M, Wan 2.1 VAE: 10 GB | none, a distilled 8-step model |
| [Krea 2 Raw](https://huggingface.co/krea/Krea-2-Raw) | Krea 2 Raw Q4_K_M\*, Qwen3-VL-4B Instruct Q4_K_M, Wan 2.1 VAE: 10 GB | none |
| [MiniMax-H3-Image](https://huggingface.co/MiniMaxAI/MiniMax-H3-Image) | MiniMax-H3-Image pruned Q4_K_M\*, Qwen3-VL-4B Instruct Q4_K_M with the P-H3 text connector\*, MiniMax-H3-Image VAE\*: 16.6 GB | none, a fixed 6-step schedule |
| [P-H3-Image](https://huggingface.co/PrunaAI/P-H3-Image) | P-H3-Image AD-Q4_K\*, Qwen3-VL-4B Instruct Q4_K_M with the P-H3 text connector\*, P-H3-Image VAE\*: 19.9 GB | none, a fixed 8-step schedule |
| [SDXL](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0) | SDXL base 1.0, SDXL VAE fp16 fix: 7.7 GB | [SDXL-Lightning](https://huggingface.co/ByteDance/SDXL-Lightning) 8-step LoRA |
| [Qwen-Image 2.1 Turbo](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo) | Qwen-Image 2.1 Turbo Q4_K_M\*, Qwen3-VL-8B Instruct Q4_K_M, Qwen-Image 2.1 VAE\*: 9.9 GB | none, a fixed 8-step schedule |
| [Qwen-Image 2.1](https://huggingface.co/Qwen/Qwen-Image-2.1) | Qwen-Image 2.1 Q4_K\*, Qwen3-VL-8B Instruct Q4_K_M, Qwen-Image 2.1 VAE\*: 9.9 GB | none |

\* You get these files yourself (see below).

Z-Image, MOSS-Image and ERNIE-Image, and the text encoders, are licensed under Apache-2.0 by their
authors. SDXL and SDXL-Lightning are under the CreativeML Open RAIL++-M license, with its use
restrictions, and the SDXL VAE fp16 fix under MIT. Krea 2 is under the Krea 2 Community License,
MiniMax-H3-Image under the MiniMax-H3-Image Community License, P-H3-Image under the MiniMax H3
Community License and Qwen-Image 2.1 under the Qwen Research License (non-commercial use only):
they limit commercial use or where the models may be used, and ask whoever runs them to accept
their terms. The service does not download those files for you; read the license on the model's page
before you get them. The models are not part of this repository: `models.json` pins each file it
downloads (Hugging Face revision, size and SHA-256), and the service downloads a model when you
ask for it. Models marked `featured` are always offered in the model list; the others are listed
on the Models tab and join the list once they are on the computer.

A model without a speed-up LoRA runs only at Slow, and Quality picks its step count. MiniMax-H3-Image,
P-H3-Image and Qwen-Image 2.1 Turbo sample on a fixed schedule from their stable-diffusion.cpp
recipe, so their step count cannot be changed (`fixedSteps`: every step count of the model is the
same). Some models need width and height in larger steps than 16 px (`sizeMultiple`): 32 for the
H3 models and Qwen-Image 2.1, 64 for SDXL.

## Settings

Basic settings are two choices of three. Speed is the weight of the model's speed-up LoRA: Slow
runs without it, Normal at 0.5, Fast at 1. Quality picks one of three step counts; each model has
its own table of steps and CFG for every speed in `models.json` (`presets`). Advanced shows the
same values and lets you set them yourself: LoRA weight 0 to 1, steps 1 to 100, CFG 1 to 10, width
and height from 512 px in steps of 16 up to 4 megapixels, and the seed. Changed Advanced values are
used instead of Basic until you reset them. The settings and the chosen model are kept in
`<home>/data/images/settings.json`.

**Source image**, between the model and the generation settings, is collapsed and empty at first.
Pick or drop a PNG, JPEG or WebP there and the image starts from it instead of noise (image to
image); **Denoising strength** sets how much of it is redrawn: 0 keeps the source image, 1 draws
from the prompt alone. The page crops the picture from the centre and scales it to the image size
before sending it. The source image is not kept (the section is empty again after a reload); the
strength is kept with the settings and in the JSON file of the image.

A file whose license does not allow downloading it for you has no `url` in `models.json` but a
`manual` entry: the page to get it from and a name pattern, and the size of the suggested file
for the Models tab. The Models tab shows where to put it; any file in that folder whose name
matches the pattern is used, so it does not need renaming. The P-H3 text connector is the
exception: it is published as `diffusion_pytorch_model.safetensors`, so it is saved as
`p-h3-image_text_connector.safetensors`.

Files go to the engine's own folder, `<home>/models/sd/` (`checkpoints/`, `diffusion_models/`,
`text_encoders/`, `tokenizers/`, `vae/`, `loras/`), so other services and the sd-server web UI see them too. A
download resumes where it stopped; a file is used only after its SHA-256 matched. The check is
remembered in `<home>/data/images/models-verified.json` together with the file size and time, so
files are not hashed again on every start.

## How it works

The manifest lists `"engines": ["sd"]`, so installing Images installs stable-diffusion.cpp too.
The backend asks the host for the engine (`acquireEngine`), keeps its address and key and never
passes the key to the page. Each generation is a job of the native sd-server API
(`POST /sdcpp/v1/img_gen` with the recipe, the component files and the LoRA, and for image to
image `init_image` and `strength`), followed until it is
done; the page shows the stage and the sampling step, and can cancel it. One image at a time.

Every image is a PNG with a JSON file next to it: prompt, model, LoRA weight, steps, CFG (and the
Basic speed and quality they come from), size, seed, the denoising strength of image to image, time
and, once sent, the media library asset id. The History tab pages through them, filtered by words of the prompt and by model. The media library gets the PNG with the same details as
metadata, through its public address with an access token issued for it.

Local image generation is never filtered. When a signed-in user sends an image to the Crealika
media library, the page runs a client-side pre-upload check in WebAssembly so high-confidence
disallowed images are rejected before uploading bytes. On the first upload, the service downloads
and SHA-256-verifies the ONNX model ([Marqo/nsfw-image-detection-384](https://huggingface.co/Marqo/nsfw-image-detection-384),
Apache-2.0) and the [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) WASM runtime (MIT)
into `<home>/data/images/media-check/`. If the local check cannot run, the upload proceeds and the
Crealika media library still performs authoritative server-side moderation.

When **Transparent background** is checked, the page runs [BEN3](https://huggingface.co/PramaLLC/BEN3)
(MIT, ONNX export at [Crealika/BEN3-ONNX](https://huggingface.co/Crealika/BEN3-ONNX)) in ONNX Runtime Web
after generation and saves the resulting RGBA PNG back to `<home>/output/images`. On first use, the service
downloads and SHA-256-verifies `ben3.onnx` and the WASM runtime into `<home>/data/images/bg-removal/`
(`CREALIKA_BG_REMOVAL_MANIFEST` overrides the manifest for development, and `scripts/export-ben3-onnx.py`
reproduces the ONNX export from `ben3.pth`).

## Layout

```
crealika-service.json   manifest: id, version, runtime, entry, engines
models.json             model files and generation settings of each model and mode
server.js               service HTTP server: page and /api/...
src/models.js           which files are on disk, downloading and checking them
src/generator.js        generation through sd-server, the output files
src/settings.js         the saved settings of the Generate form
src/media.js            sending an image to the media library
src/media-check.js      on-demand download and SHA-256 verification of pre-upload check assets
src/bg-removal.js       on-demand download and SHA-256 verification of BEN3 background removal assets
lib/crealika-service.js Crealika Desktop service glue (same as in the template service)
vendor/crealika-ui-core copy of Crealika UI core (scripts/sync-ui-core.js)
public/                 service page (including public/media-check.js and public/bg-removal.js)
test/                   unit tests and the service started with a fake host, engine and media library
scripts/                Crealika UI core sync, BEN3 ONNX export, release archive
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
