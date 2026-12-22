import type { OcrWordBox } from '@qiandu/shared';

interface PdfPageOcrLayerProps {
  readonly wordBoxes: readonly OcrWordBox[];
  readonly stageHeight: number;
}

/**
 * Transparent selectable word-box overlay rendered over scanned PDF pages
 * when no native text layer exists. Uses normalized [0..1] OCR word coordinates
 * and carries exact canonical offsets on each span for layerType='ocr' anchors.
 */
export function PdfPageOcrLayer({
  wordBoxes,
  stageHeight,
}: PdfPageOcrLayerProps) {
  if (wordBoxes.length === 0) {
    return null;
  }

  return (
    <div
      data-ocr-text-layer="true"
      aria-label="OCR 可选文字层"
      className="qiandu-ocr-text-layer"
    >
      {wordBoxes.map((box) => {
        const fontSize = Math.max(
          8,
          Math.round(box.height * stageHeight * 0.85),
        );
        return (
          <span
            key={`${box.index}:${box.startOffset}`}
            data-ocr-start={box.startOffset}
            data-ocr-end={box.endOffset}
            style={{
              left: `${box.x * 100}%`,
              top: `${box.y * 100}%`,
              width: `${box.width * 100}%`,
              height: `${box.height * 100}%`,
              fontSize: `${fontSize}px`,
            }}
          >
            {box.text}
          </span>
        );
      })}
    </div>
  );
}
