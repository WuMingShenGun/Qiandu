use oar_ocr::core::config::OrtSessionConfig;
use oar_ocr::oarocr::OAROCRBuilder;
use oar_ocr::predictors::TextDetectionConfig;
use oar_ocr::processors::LimitType;
use oar_ocr::utils::load_image;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const SIDECAR_VERSION: &str = env!("CARGO_PKG_VERSION");
const OAR_OCR_VERSION: &str = "0.12.0";

#[derive(Debug, Serialize)]
struct JsonLine {
    text: String,
    score: f32,
    #[serde(rename = "box")]
    box_points: [[f32; 2]; 4],
}

impl JsonLine {
    fn from_region(text: String, score: f32, raw_points: &[[f32; 2]]) -> Option<Self> {
        let box_points = to_quad(raw_points)?;
        Some(Self {
            text,
            score,
            box_points,
        })
    }
}

#[derive(Debug, Serialize)]
struct JsonOutput<'a> {
    width: u32,
    height: u32,
    lines: &'a [JsonLine],
}

struct CliArgs {
    version: bool,
    det: Option<PathBuf>,
    rec: Option<PathBuf>,
    dict: Option<PathBuf>,
    image: Option<PathBuf>,
    threads: usize,
    format: String,
    tier: String,
}

fn parse_args<I>(args: I) -> Result<CliArgs, String>
where
    I: IntoIterator<Item = String>,
{
    let mut parsed = CliArgs {
        version: false,
        det: None,
        rec: None,
        dict: None,
        image: None,
        threads: 2,
        format: String::from("json"),
        tier: String::from("small"),
    };

    let mut iter = args.into_iter();
    while let Some(flag) = iter.next() {
        match flag.as_str() {
            "--version" | "-V" => {
                parsed.version = true;
                return Ok(parsed);
            }
            "--det" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --det"))?;
                parsed.det = Some(PathBuf::from(value));
            }
            "--rec" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --rec"))?;
                parsed.rec = Some(PathBuf::from(value));
            }
            "--dict" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --dict"))?;
                parsed.dict = Some(PathBuf::from(value));
            }
            "--image" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --image"))?;
                parsed.image = Some(PathBuf::from(value));
            }
            "--threads" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --threads"))?;
                let threads = value
                    .parse::<usize>()
                    .map_err(|_| format!("Invalid --threads value: {value}"))?;
                if threads == 0 {
                    return Err(String::from("--threads must be >= 1"));
                }
                parsed.threads = threads;
            }
            "--format" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --format"))?;
                if value != "json" {
                    return Err(format!("Unsupported --format value: {value} (expected json)"));
                }
                parsed.format = value;
            }
            "--tier" => {
                let value = iter
                    .next()
                    .ok_or_else(|| String::from("Missing value for --tier"))?;
                if value != "small" && value != "medium" {
                    return Err(format!(
                        "Unsupported --tier value: {value} (expected small or medium)"
                    ));
                }
                parsed.tier = value;
            }
            other => {
                return Err(format!("Unknown argument: {other}"));
            }
        }
    }

    Ok(parsed)
}

fn to_quad(points: &[[f32; 2]]) -> Option<[[f32; 2]; 4]> {
    if points.is_empty() {
        return None;
    }
    if points
        .iter()
        .any(|&[x, y]| !x.is_finite() || !y.is_finite())
    {
        return None;
    }
    if points.len() == 4 {
        return Some([points[0], points[1], points[2], points[3]]);
    }
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for &[x, y] in points {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
        return None;
    }
    Some([
        [min_x, min_y],
        [max_x, min_y],
        [max_x, max_y],
        [min_x, max_y],
    ])
}

fn detection_config_for_tier(tier: &str) -> TextDetectionConfig {
    if tier == "medium" {
        // PP-OCRv6 Medium uses higher-precision DBPostProcess defaults.
        return TextDetectionConfig {
            score_threshold: 0.3,
            box_threshold: 0.5,
            unclip_ratio: 1.5,
            max_candidates: 3000,
            limit_side_len: Some(64),
            limit_type: Some(LimitType::Min),
            max_side_len: Some(4000),
        };
    }
    // Matches verified PaddleX PP-OCRv6 Small `inference.yml` DBPostProcess thresholds.
    TextDetectionConfig {
        score_threshold: 0.2,
        box_threshold: 0.45,
        unclip_ratio: 1.4,
        max_candidates: 3000,
        limit_side_len: Some(64),
        limit_type: Some(LimitType::Min),
        max_side_len: Some(4000),
    }
}

fn run() -> Result<(), String> {
    let args = parse_args(std::env::args().skip(1))?;
    if args.version {
        println!(
            "qiandu-local-ocr {SIDECAR_VERSION} (oar-ocr {OAR_OCR_VERSION}, onnxruntime CPU)"
        );
        return Ok(());
    }

    let det = args
        .det
        .ok_or_else(|| String::from("Missing required argument --det"))?;
    let rec = args
        .rec
        .ok_or_else(|| String::from("Missing required argument --rec"))?;
    let dict = args
        .dict
        .ok_or_else(|| String::from("Missing required argument --dict"))?;
    let image_path = args
        .image
        .ok_or_else(|| String::from("Missing required argument --image"))?;

    let ort_config = OrtSessionConfig::new().with_intra_threads(args.threads);
    let ocr = OAROCRBuilder::new(det, rec, dict)
        .ort_session(ort_config)
        .text_detection_config(detection_config_for_tier(&args.tier))
        .build()
        .map_err(|err| format!("Failed to initialize PP-OCRv6 pipeline: {err}"))?;

    let image = load_image(Path::new(&image_path))
        .map_err(|err| format!("Failed to load image {}: {err}", image_path.display()))?;
    let width = image.width();
    let height = image.height();

    let results = ocr
        .predict(&[image])
        .map_err(|err| format!("OCR inference failed: {err}"))?;

    let mut owned_lines: Vec<JsonLine> = Vec::new();
    if let Some(page) = results.first() {
        for region in &page.text_regions {
            let Some(text) = region.text.as_ref() else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let score = region.confidence.unwrap_or(0.0);
            let pts: Vec<[f32; 2]> = region
                .bounding_box
                .points
                .iter()
                .map(|p| [p.x, p.y])
                .collect();
            if let Some(line) = JsonLine::from_region(trimmed.to_owned(), score, &pts) {
                owned_lines.push(line);
            }
        }
    }

    if args.format != "json" {
        return Err(format!("Unsupported --format value: {}", args.format));
    }

    let output = JsonOutput {
        width,
        height,
        lines: &owned_lines,
    };

    let json = serde_json::to_string(&output)
        .map_err(|err| format!("Failed to serialize OCR output JSON: {err}"))?;
    println!("{json}");
    Ok(())
}

fn main() -> ExitCode {
    if let Err(message) = run() {
        eprintln!("qiandu-local-ocr error: {message}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
