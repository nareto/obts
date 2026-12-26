//! Image attachments: which extensions the bridge serves, the revision of an
//! image body, and downscaling for model input limits.
//!
//! Images are never projected or indexed. They are read from the visible
//! headless vault on demand and hashed per read, so their revision domain is
//! deliberately distinct from [`crate::store::whole_file_revision`]: an image
//! revision can never be accepted as a text revision.

use std::io::Cursor;

use base64::Engine;
use image::{ImageFormat, ImageReader, Limits, imageops::FilterType};
use sha2::{Digest, Sha256};

use crate::config::ImageConfig;

/// Image extensions the bridge serves, matched case-insensitively. SVG is
/// deliberately absent: it is XML, has no raster decoder, and is not an MCP
/// image type.
pub const IMAGE_EXTENSIONS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];

/// Whether `path` names an image attachment the bridge serves.
pub fn is_image_path(path: &str) -> bool {
    let Some((_, extension)) = path.rsplit_once('.') else {
        return false;
    };
    IMAGE_EXTENSIONS
        .iter()
        .any(|candidate| extension.eq_ignore_ascii_case(candidate))
}

/// MIME type of an image path, or `None` when the path is not an image type.
pub fn image_mime_type(path: &str) -> Option<&'static str> {
    if !is_image_path(path) {
        return None;
    }
    let (_, extension) = path.rsplit_once('.')?;
    Some(if extension.eq_ignore_ascii_case("png") {
        "image/png"
    } else if extension.eq_ignore_ascii_case("jpg") || extension.eq_ignore_ascii_case("jpeg") {
        "image/jpeg"
    } else if extension.eq_ignore_ascii_case("gif") {
        "image/gif"
    } else {
        "image/webp"
    })
}

/// Whole-image revision over the exact image bytes, in a domain that cannot
/// collide with a text-file revision.
pub fn image_revision(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"vault-image-content-v1:\0");
    hasher.update(bytes);
    format!("v1:sha256:{}", hex::encode(hasher.finalize()))
}

/// An image prepared for one response.
#[derive(Debug, Clone)]
pub struct PreparedImage {
    pub bytes: Vec<u8>,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: usize,
    pub original_width: u32,
    pub original_height: u32,
    pub original_size_bytes: usize,
    pub downscaled: bool,
    pub byte_cap_exceeded: bool,
    pub animated_truncated: bool,
}

impl PreparedImage {
    pub fn base64(&self) -> String {
        base64::engine::general_purpose::STANDARD.encode(&self.bytes)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ImageError {
    #[error("unsupported image type")]
    UnsupportedType,
    #[error("image is larger than the configured maximum source size")]
    SourceTooLarge,
    #[error("the bytes are {actual}, not {expected}")]
    WrongType {
        expected: &'static str,
        actual: &'static str,
    },
    #[error("image has more pixels than the bridge decodes")]
    TooManyPixels,
    #[error("image cannot be decoded")]
    Undecodable,
}

impl From<image::ImageError> for ImageError {
    fn from(error: image::ImageError) -> Self {
        match error {
            image::ImageError::Limits(_) => Self::TooManyPixels,
            _ => Self::Undecodable,
        }
    }
}

fn limits(config: &ImageConfig) -> Limits {
    let mut limits = Limits::default();
    let long_side = Some(config.max_decoded_long_side());
    limits.max_image_width = long_side;
    limits.max_image_height = long_side;
    limits.max_alloc = Some(64 * 1024 * 1024);
    limits
}

/// Decodes, downscales and re-encodes one image so it fits the configured
/// model input limits. Returns the original bytes unchanged when it already
/// fits.
pub fn prepare_image(
    path: &str,
    bytes: Vec<u8>,
    config: &ImageConfig,
) -> Result<PreparedImage, ImageError> {
    let mime_type = image_mime_type(path).ok_or(ImageError::UnsupportedType)?;
    let max_bytes = config.max_bytes as usize;
    let original_size_bytes = bytes.len();
    if original_size_bytes as u64 > config.max_source_bytes {
        return Err(ImageError::SourceTooLarge);
    }
    let format = format_for_path(path).ok_or(ImageError::UnsupportedType)?;
    let (dynamic, animated_truncated) = decode(format, &bytes, config)?;
    let original_width = dynamic.width();
    let original_height = dynamic.height();

    let long_side = original_width.max(original_height);
    if long_side <= config.max_long_side && original_size_bytes <= max_bytes {
        return Ok(PreparedImage {
            size_bytes: original_size_bytes,
            bytes,
            mime_type: mime_type.to_string(),
            width: original_width,
            height: original_height,
            original_width,
            original_height,
            original_size_bytes,
            downscaled: false,
            byte_cap_exceeded: false,
            animated_truncated,
        });
    }

    let mut smallest: Option<(Vec<u8>, u32, u32)> = None;
    let mut target = config.max_long_side.max(1);
    for _ in 0..4 {
        let (width, height) = scaled_dimensions(original_width, original_height, target);
        let resized = if width == original_width && height == original_height {
            dynamic.clone()
        } else {
            dynamic.resize_exact(width, height, FilterType::Lanczos3)
        };
        let mut encoded = Vec::new();
        resized
            .write_to(&mut Cursor::new(&mut encoded), ImageFormat::Png)
            .map_err(|_| ImageError::Undecodable)?;
        let fits = encoded.len() <= max_bytes;
        let candidate_size = encoded.len();
        let better = smallest
            .as_ref()
            .is_none_or(|(best, _, _)| candidate_size < best.len());
        if better {
            smallest = Some((encoded.clone(), resized.width(), resized.height()));
        }
        if fits {
            return Ok(PreparedImage {
                size_bytes: candidate_size,
                bytes: encoded,
                mime_type: "image/png".to_string(),
                width: resized.width(),
                height: resized.height(),
                original_width,
                original_height,
                original_size_bytes,
                downscaled: true,
                byte_cap_exceeded: false,
                animated_truncated,
            });
        }
        if target <= 1 {
            break;
        }
        target = (target / 2).max(1);
    }

    let (bytes, width, height) = smallest.ok_or(ImageError::Undecodable)?;
    let size_bytes = bytes.len();
    Ok(PreparedImage {
        bytes,
        mime_type: "image/png".to_string(),
        width,
        height,
        size_bytes,
        original_width,
        original_height,
        original_size_bytes,
        downscaled: true,
        byte_cap_exceeded: true,
        animated_truncated,
    })
}

/// Checks that `bytes` really are the image type `path` names, by its signature
/// and by a full decode within the read limits, so the bridge never stores an
/// image it could not read back.
pub fn verify_image(path: &str, bytes: &[u8], config: &ImageConfig) -> Result<(), ImageError> {
    let expected = format_for_path(path).ok_or(ImageError::UnsupportedType)?;
    let actual = image::guess_format(bytes).map_err(|_| ImageError::Undecodable)?;
    if actual != expected {
        return Err(ImageError::WrongType {
            expected: expected.to_mime_type(),
            actual: actual.to_mime_type(),
        });
    }
    decode(expected, bytes, config).map(|_| ())
}

/// Decodes one image within the configured limits; a GIF yields its first frame
/// and whether more frames follow.
fn decode(
    format: ImageFormat,
    bytes: &[u8],
    config: &ImageConfig,
) -> Result<(image::DynamicImage, bool), ImageError> {
    if format == ImageFormat::Gif {
        return decode_gif_first_frame(bytes, config);
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits(config));
    Ok((reader.decode()?, false))
}

fn format_for_path(path: &str) -> Option<ImageFormat> {
    let (_, extension) = path.rsplit_once('.')?;
    Some(if extension.eq_ignore_ascii_case("png") {
        ImageFormat::Png
    } else if extension.eq_ignore_ascii_case("jpg") || extension.eq_ignore_ascii_case("jpeg") {
        ImageFormat::Jpeg
    } else if extension.eq_ignore_ascii_case("gif") {
        ImageFormat::Gif
    } else if extension.eq_ignore_ascii_case("webp") {
        ImageFormat::WebP
    } else {
        return None;
    })
}

/// Decodes a GIF's first frame once and reports whether more frames follow, so
/// an animated attachment is neither served partially by accident nor decoded
/// twice.
fn decode_gif_first_frame(
    bytes: &[u8],
    config: &ImageConfig,
) -> Result<(image::DynamicImage, bool), ImageError> {
    use image::AnimationDecoder;
    use image::ImageDecoder as _;
    let mut decoder =
        image::codecs::gif::GifDecoder::new(std::io::BufReader::new(Cursor::new(bytes)))?;
    decoder.set_limits(limits(config))?;
    let mut frames = decoder.into_frames();
    let first = frames.next().ok_or(ImageError::Undecodable)??;
    let animated_truncated = frames.next().is_some();
    Ok((
        image::DynamicImage::ImageRgba8(first.into_buffer()),
        animated_truncated,
    ))
}

/// [`prepare_image`] for callers on an async worker: decoding, resizing and
/// re-encoding are CPU work and must not block the runtime.
pub async fn prepare_image_blocking(
    path: String,
    bytes: Vec<u8>,
    config: ImageConfig,
) -> Result<PreparedImage, ImageError> {
    tokio::task::spawn_blocking(move || prepare_image(&path, bytes, &config))
        .await
        .map_err(|_| ImageError::Undecodable)?
}

/// [`verify_image`] for callers on an async worker. The bytes come back for the
/// write they were checked for.
pub async fn verify_image_blocking(
    path: String,
    bytes: Vec<u8>,
    config: ImageConfig,
) -> Result<Vec<u8>, ImageError> {
    tokio::task::spawn_blocking(move || verify_image(&path, &bytes, &config).map(|()| bytes))
        .await
        .map_err(|_| ImageError::Undecodable)?
}

fn scaled_dimensions(width: u32, height: u32, target_long_side: u32) -> (u32, u32) {
    let long_side = width.max(height).max(1);
    if long_side <= target_long_side {
        return (width.max(1), height.max(1));
    }
    let scale = f64::from(target_long_side) / f64::from(long_side);
    let scaled_width = (f64::from(width) * scale).round().max(1.0) as u32;
    let scaled_height = (f64::from(height) * scale).round().max(1.0) as u32;
    (scaled_width.max(1), scaled_height.max(1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8, 255])
        });
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .expect("encode png");
        bytes
    }

    #[test]
    fn image_paths_are_case_insensitive_and_exclude_svg() {
        for path in [
            "Attachments/Plan.PNG",
            "a/b.jpg",
            "a/b.jpeg",
            "a/b.gif",
            "a/b.WebP",
        ] {
            assert!(is_image_path(path), "{path}");
        }
        for path in [
            "Notes/Inbox/Plan.md",
            "Attachments/diagram.svg",
            "Attachments/noextension",
            "Attachments/",
        ] {
            assert!(!is_image_path(path), "{path}");
        }
        assert_eq!(image_mime_type("a/B.JPG"), Some("image/jpeg"));
        assert_eq!(image_mime_type("a/B.JPEG"), Some("image/jpeg"));
        assert_eq!(image_mime_type("a/b.webp"), Some("image/webp"));
        assert_eq!(image_mime_type("a/b.svg"), None);
    }

    #[test]
    fn image_revision_uses_its_own_domain_separator() {
        let revision = image_revision(b"png-bytes");
        assert!(revision.starts_with("v1:sha256:"));
        assert_ne!(revision, crate::store::whole_file_revision("png-bytes"));
        assert_eq!(revision, image_revision(b"png-bytes"));
        assert_ne!(revision, image_revision(b"png-bytes "));
    }

    #[test]
    fn small_image_is_returned_unchanged() {
        let bytes = png(16, 16);
        let config = ImageConfig::default();
        let prepared =
            prepare_image("Attachments/small.png", bytes.clone(), &config).expect("prepare image");
        assert!(!prepared.downscaled);
        assert!(!prepared.byte_cap_exceeded);
        assert_eq!(prepared.bytes, bytes);
        assert_eq!(prepared.mime_type, "image/png");
        assert_eq!((prepared.width, prepared.height), (16, 16));
        assert_eq!(prepared.original_size_bytes, bytes.len());
        assert_eq!(prepared.size_bytes, bytes.len());
    }

    #[test]
    fn large_image_is_downscaled_to_the_configured_long_side() {
        let bytes = png(1200, 600);
        let config = ImageConfig {
            max_long_side: 300,
            ..ImageConfig::default()
        };
        let prepared =
            prepare_image("Attachments/large.png", bytes.clone(), &config).expect("downscale");
        assert!(prepared.downscaled);
        assert!(!prepared.byte_cap_exceeded);
        assert_eq!(prepared.width.max(prepared.height), 300);
        assert_eq!((prepared.width, prepared.height), (300, 150));
        assert_eq!(
            (prepared.original_width, prepared.original_height),
            (1200, 600)
        );
        assert_eq!(prepared.original_size_bytes, bytes.len());
        assert_eq!(prepared.mime_type, "image/png");
        assert!(prepared.size_bytes <= config.max_bytes as usize);
        let decoded = image::load_from_memory(&prepared.bytes).expect("decode result");
        assert_eq!((decoded.width(), decoded.height()), (300, 150));
    }

    #[test]
    fn byte_cap_halves_the_target_side_and_reports_the_overflow() {
        let bytes = png(600, 600);
        let config = ImageConfig {
            max_long_side: 600,
            max_bytes: 1,
            ..ImageConfig::default()
        };
        let prepared = prepare_image("Attachments/big.png", bytes.clone(), &config)
            .expect("downscale to the smallest attempt");
        assert!(prepared.downscaled);
        assert!(prepared.byte_cap_exceeded);
        assert!(prepared.size_bytes > config.max_bytes as usize);
        assert!(prepared.width <= 75, "{}", prepared.width);
        assert_eq!(prepared.original_size_bytes, bytes.len());
    }

    #[test]
    fn oversized_original_is_refused() {
        let bytes = png(32, 32);
        let config = ImageConfig {
            max_source_bytes: (bytes.len() - 1) as u64,
            ..ImageConfig::default()
        };
        let error = prepare_image("Attachments/oversized.png", bytes, &config).unwrap_err();
        assert!(matches!(error, ImageError::SourceTooLarge));
    }

    #[test]
    fn undecodable_and_unsupported_input_fails_closed() {
        let config = ImageConfig::default();
        let error =
            prepare_image("Attachments/broken.png", b"not an image".to_vec(), &config).unwrap_err();
        assert!(matches!(error, ImageError::Undecodable));
        let error =
            prepare_image("Attachments/diagram.svg", b"<svg/>".to_vec(), &config).unwrap_err();
        assert!(matches!(error, ImageError::UnsupportedType));
    }

    #[test]
    fn verification_accepts_only_the_type_the_path_names() {
        let config = ImageConfig::default();
        let pixels = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            4,
            4,
            image::Rgb([9, 8, 7]),
        ));
        for (extension, format) in [
            ("png", ImageFormat::Png),
            ("jpg", ImageFormat::Jpeg),
            ("jpeg", ImageFormat::Jpeg),
            ("gif", ImageFormat::Gif),
            ("webp", ImageFormat::WebP),
        ] {
            let mut bytes = Vec::new();
            pixels
                .write_to(&mut Cursor::new(&mut bytes), format)
                .expect("encode");
            verify_image(&format!("a/b.{extension}"), &bytes, &config).expect(extension);
            let other = if extension == "png" { "gif" } else { "png" };
            assert!(
                matches!(
                    verify_image(&format!("a/b.{other}"), &bytes, &config),
                    Err(ImageError::WrongType { .. })
                ),
                "{extension} bytes are not {other}"
            );
        }

        // A signature alone is not an image, and neither is markup.
        let mut truncated = png(64, 64);
        truncated.truncate(truncated.len() / 2);
        for bytes in [
            truncated.as_slice(),
            b"\x89PNG\r\n\x1a\n<script>".as_slice(),
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".as_slice(),
            b"".as_slice(),
        ] {
            assert!(matches!(
                verify_image("a/b.png", bytes, &config),
                Err(ImageError::Undecodable)
            ));
        }
        assert!(matches!(
            verify_image("a/b.svg", b"<svg/>", &config),
            Err(ImageError::UnsupportedType)
        ));
        let small = ImageConfig {
            max_long_side: 1,
            ..ImageConfig::default()
        };
        assert!(matches!(
            verify_image("a/b.png", &png(1_600, 1), &small),
            Err(ImageError::TooManyPixels)
        ));
    }

    #[test]
    fn animated_gif_reports_a_truncated_animation_and_serves_the_first_frame() {
        let first = image::RgbaImage::from_pixel(8, 8, image::Rgba([255, 0, 0, 255]));
        let second = image::RgbaImage::from_pixel(8, 8, image::Rgba([0, 0, 255, 255]));
        let mut bytes = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(std::io::Cursor::new(&mut bytes));
            encoder
                .encode_frames(vec![image::Frame::new(first), image::Frame::new(second)])
                .expect("encode gif");
        }
        let prepared = prepare_image("Attachments/animated.gif", bytes, &ImageConfig::default())
            .expect("prepare gif");
        assert!(prepared.animated_truncated);
        assert_eq!(prepared.mime_type, "image/gif");
        assert_eq!((prepared.width, prepared.height), (8, 8));
        assert!(!prepared.downscaled);
    }
}
