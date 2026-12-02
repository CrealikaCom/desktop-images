#!/usr/bin/env python3
"""Export PramaLLC/BEN3 (MIT) PyTorch weights to a single-file ONNX model for ONNX Runtime Web.

Usage:
  python3 scripts/export-ben3-onnx.py \
    --ben3-dir /path/to/PramaLLC-BEN3 \
    --checkpoint /path/to/ben3.pth \
    --output ben3.onnx

The exported model expects:
  input: float32 tensor [1, 3, 1024, 1024], RGB normalized with ImageNet mean/std
And produces:
  alpha: float32 tensor [1, 1, 1024, 1024], foreground alpha matte in [0, 1]
"""
import argparse
import hashlib
import importlib.util
from pathlib import Path
import sys

import torch


def load_ben3_module(ben3_dir: Path):
    init_file = ben3_dir / '__init__.py'
    if not init_file.is_file():
        raise FileNotFoundError(f'Expected __init__.py inside {ben3_dir}')
    spec = importlib.util.spec_from_file_location(
        'ben3_export_pkg',
        init_file,
        submodule_search_locations=[str(ben3_dir)],
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f'Could not load BEN3 package from {ben3_dir}')
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)

    # Adapt DINOv3 state dict keys for newer transformers releases.
    original = module.model.DPTSegmentation

    class CompatibleDPT(original):
        def load_state_dict(self, state_dict, strict=True, assign=False):
            expected = self.state_dict()
            converted = {}
            for key, tensor in state_dict.items():
                target = key
                if key not in expected and key.startswith('encoder.layer.'):
                    target = key.replace('encoder.layer.', 'encoder.model.layer.', 1)
                if target in converted:
                    raise ValueError(f'Duplicate BEN3 parameter: {target}')
                converted[target] = tensor
            return super().load_state_dict(converted, strict=strict, assign=assign)

    module.model.DPTSegmentation = CompatibleDPT
    return module


class Ben3AlphaWrapper(torch.nn.Module):
    def __init__(self, core_model: torch.nn.Module):
        super().__init__()
        self.core_model = core_model

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        pred_masks, aux_out = self.core_model(x)
        pred_masks = torch.sigmoid(pred_masks)
        best_idx = aux_out.argmax(dim=1).view(-1, 1, 1, 1)
        best_idx = best_idx.expand(-1, 1, pred_masks.shape[2], pred_masks.shape[3])
        return torch.gather(pred_masks, 1, best_idx).clamp(0.0, 1.0)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description='Export PramaLLC/BEN3 to ONNX for ONNX Runtime Web.')
    parser.add_argument('--ben3-dir', required=True, type=Path, help='Path to the PramaLLC/BEN3 Python package directory')
    parser.add_argument('--checkpoint', required=True, type=Path, help='Path to ben3.pth weights')
    parser.add_argument('--output', default=Path('ben3.onnx'), type=Path, help='Output ONNX file path')
    parser.add_argument('--size', default=1024, type=int, help='Square input resolution (default: 1024)')
    parser.add_argument('--opset', default=18, type=int, help='ONNX opset version (default: 18)')
    parser.add_argument('--verify', action='store_true', help='Verify ONNX Runtime output matches PyTorch')
    args = parser.parse_args()

    ben3_mod = load_ben3_module(args.ben3_dir.resolve())
    backend = ben3_mod.BEN3(str(args.checkpoint.resolve()), device='cpu', image_size=args.size, use_fp16=False)
    backend.model.eval()
    backend.model.to(dtype=torch.float32)

    wrapper = Ben3AlphaWrapper(backend.model).eval()
    dummy = torch.zeros(1, 3, args.size, args.size, dtype=torch.float32)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with torch.inference_mode():
        torch.onnx.export(
            wrapper,
            dummy,
            str(args.output),
            export_params=True,
            external_data=False,
            opset_version=args.opset,
            do_constant_folding=True,
            input_names=['input'],
            output_names=['alpha'],
        )

    if args.verify:
        import numpy as np
        import onnxruntime as ort

        torch.manual_seed(0)
        sample = torch.randn(1, 3, args.size, args.size, dtype=torch.float32)
        with torch.inference_mode():
            expected = wrapper(sample).numpy()
        session = ort.InferenceSession(str(args.output), providers=['CPUExecutionProvider'])
        actual = session.run(['alpha'], {'input': sample.numpy()})[0]
        max_diff = float(np.max(np.abs(expected - actual)))
        print(f'verify: shape={actual.shape} min={actual.min():.4f} max={actual.max():.4f} max_diff={max_diff:.6f}')
        if max_diff > 1e-3:
            raise RuntimeError(f'ONNX output diverged from PyTorch: max_diff={max_diff}')

    size = args.output.stat().st_size
    digest = sha256_file(args.output)
    print(f'Exported: {args.output}')
    print(f'size: {size}')
    print(f'sha256: {digest}')


if __name__ == '__main__':
    main()
