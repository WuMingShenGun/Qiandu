import type { LocalPpocrTier } from './ocr-contracts.ts';

export const LOCAL_PPOCR_ENV_VARS = {
  bin: 'QIANDU_LOCAL_OCR_BIN',
  modelDir: 'QIANDU_LOCAL_OCR_MODEL_DIR',
} as const;

export const LOCAL_PPOCR_SIDECAR_BINARY_BASENAME = 'qiandu-local-ocr';

export const LOCAL_PPOCR_BUNDLED_DIR_NAME = 'local-ocr';
export const LOCAL_PPOCR_DERIVED_MODELS_SUBDIR = 'ocr-models';

export interface LocalPpocrModelFileSpec {
  readonly role: 'det' | 'rec' | 'dict';
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Path appended to ModelScope base URL (`https://www.modelscope.cn/models`). */
  readonly modelScopePath?: string;
  /** Path appended to Hugging Face base URL (`https://huggingface.co`). */
  readonly huggingFacePath?: string;
  /** Optional `inference.yml` path for deriving `ppocrv6_dict.txt` on ModelScope / HF. */
  readonly inferenceYmlModelScopePath?: string;
  readonly inferenceYmlHuggingFacePath?: string;
  readonly inferenceYmlSha256?: string;
}

export interface LocalPpocrTierManifest {
  readonly tier: LocalPpocrTier;
  readonly displayName: string;
  readonly license: 'Apache-2.0';
  readonly totalBytes: number;
  readonly files: readonly [
    LocalPpocrModelFileSpec,
    LocalPpocrModelFileSpec,
    LocalPpocrModelFileSpec,
  ];
}

const PPOCRV6_SHARED_DICT: LocalPpocrModelFileSpec = {
  role: 'dict',
  filename: 'ppocrv6_dict.txt',
  bytes: 74_947,
  sha256: 'b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d',
  inferenceYmlModelScopePath:
    'PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/master/inference.yml',
  inferenceYmlHuggingFacePath:
    'PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/main/inference.yml',
  inferenceYmlSha256:
    'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
};

/**
 * Verified official PaddlePaddle PP-OCRv6 Apache-2.0 ONNX exports
 * (identical across ModelScope `PaddlePaddle/*`, Hugging Face, and `GreatV/oar-ocr` v0.7.0).
 * Shared between server runtime model manager and Windows packaging scripts.
 */
export const LOCAL_PPOCR_MODELS: Readonly<
  Record<LocalPpocrTier, LocalPpocrTierManifest>
> = {
  small: {
    tier: 'small',
    displayName: 'PP-OCRv6 Small',
    license: 'Apache-2.0',
    totalBytes: 9_880_512 + 21_159_378 + 74_947,
    files: [
      {
        role: 'det',
        filename: 'pp-ocrv6_small_det.onnx',
        bytes: 9_880_512,
        sha256:
          'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
        modelScopePath:
          'PaddlePaddle/PP-OCRv6_small_det_onnx/resolve/master/inference.onnx',
        huggingFacePath:
          'PaddlePaddle/PP-OCRv6_small_det_onnx/resolve/main/inference.onnx',
      },
      {
        role: 'rec',
        filename: 'pp-ocrv6_small_rec.onnx',
        bytes: 21_159_378,
        sha256:
          '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
        modelScopePath:
          'PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/master/inference.onnx',
        huggingFacePath:
          'PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/main/inference.onnx',
      },
      PPOCRV6_SHARED_DICT,
    ],
  },
  medium: {
    tier: 'medium',
    displayName: 'PP-OCRv6 Medium',
    license: 'Apache-2.0',
    totalBytes: 62_032_837 + 76_554_979 + 74_947,
    files: [
      {
        role: 'det',
        filename: 'pp-ocrv6_medium_det.onnx',
        bytes: 62_032_837,
        sha256:
          'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1',
        modelScopePath:
          'PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/master/inference.onnx',
        huggingFacePath:
          'PaddlePaddle/PP-OCRv6_medium_det_onnx/resolve/main/inference.onnx',
      },
      {
        role: 'rec',
        filename: 'pp-ocrv6_medium_rec.onnx',
        bytes: 76_554_979,
        sha256:
          '9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba',
        modelScopePath:
          'PaddlePaddle/PP-OCRv6_medium_rec_onnx/resolve/master/inference.onnx',
        huggingFacePath:
          'PaddlePaddle/PP-OCRv6_medium_rec_onnx/resolve/main/inference.onnx',
      },
      PPOCRV6_SHARED_DICT,
    ],
  },
};
