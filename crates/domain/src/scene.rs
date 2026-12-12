use super::{Error, Id, scene_id};
use base64::{Engine, engine::general_purpose::STANDARD};
use imagesize::{Compression, ImageSize, ImageType};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
};

const INVALID_ELEMENT: Error = Error::Invalid("Invalid drawing element or reference.");
pub(super) const INVALID_IMAGE: Error = Error::Invalid("Invalid or oversized drawing image.");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImagePolicy {
    mime_types: Vec<String>,
    max_file_bytes: usize,
    max_dimension: usize,
    max_pixels: usize,
    max_scene_pixels: usize,
    max_scene_files: usize,
    max_scene_data_url_bytes: usize,
}

static IMAGES: LazyLock<ImagePolicy> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../scene-image-policy.json"))
        .expect("valid scene image policy")
});

pub(super) fn max_scene_pixels() -> usize {
    IMAGES.max_scene_pixels
}

pub(super) fn max_scene_files() -> usize {
    IMAGES.max_scene_files
}

pub(super) fn max_scene_data_url_bytes() -> usize {
    IMAGES.max_scene_data_url_bytes
}

pub fn validate_image(mime: &str, data_url: &str) -> Result<ImageSize, Error> {
    if !IMAGES.mime_types.iter().any(|allowed| allowed == mime) {
        return Err(INVALID_IMAGE);
    }
    let prefix = format!("data:{mime};base64,");
    let data = data_url.strip_prefix(&prefix).ok_or(INVALID_IMAGE)?;
    if data.is_empty() || data.len() > IMAGES.max_file_bytes.div_ceil(3) * 4 {
        return Err(INVALID_IMAGE);
    }
    let bytes = STANDARD.decode(data).map_err(|_| INVALID_IMAGE)?;
    if bytes.len() > IMAGES.max_file_bytes {
        return Err(INVALID_IMAGE);
    }
    let size = if mime == "image/svg+xml" {
        svg_size(&bytes)?
    } else {
        let expected = match mime {
            "image/png" => ImageType::Png,
            "image/jpeg" => ImageType::Jpeg,
            "image/gif" => ImageType::Gif,
            "image/webp" => ImageType::Webp,
            "image/avif" => ImageType::Heif(Compression::Av1),
            _ => return Err(INVALID_IMAGE),
        };
        if imagesize::image_type(&bytes).ok() != Some(expected) {
            return Err(INVALID_IMAGE);
        }
        imagesize::blob_size(&bytes).map_err(|_| INVALID_IMAGE)?
    };
    if !(1..=IMAGES.max_dimension).contains(&size.width)
        || !(1..=IMAGES.max_dimension).contains(&size.height)
        || size.width * size.height > IMAGES.max_pixels
    {
        return Err(INVALID_IMAGE);
    }
    Ok(size)
}

fn svg_size(bytes: &[u8]) -> Result<ImageSize, Error> {
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID_IMAGE)?;
    let doc = roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            nodes_limit: 12_000,
            ..Default::default()
        },
    )
    .map_err(|_| INVALID_IMAGE)?;
    let svg = doc.root_element();
    if svg.tag_name().name() != "svg" {
        return Err(INVALID_IMAGE);
    }
    for node in doc.descendants() {
        if node.is_pi() {
            return Err(INVALID_IMAGE);
        }
        if !node.is_element() {
            continue;
        }
        if !matches!(
            node.tag_name().namespace(),
            None | Some("http://www.w3.org/2000/svg")
        ) || matches!(
            node.tag_name().name(),
            "a" | "script"
                | "foreignObject"
                | "style"
                | "image"
                | "feImage"
                | "animate"
                | "animateMotion"
                | "animateTransform"
                | "set"
        ) || node.attributes().any(|attr| {
            let name = attr.name().to_ascii_lowercase();
            let value = attr.value().to_ascii_lowercase();
            name.starts_with("on")
                || matches!(name.as_str(), "style" | "base" | "src")
                || (name == "href" && !value.starts_with('#'))
                || value
                    .split("url(")
                    .skip(1)
                    .any(|url| !url.trim_start().starts_with('#'))
        }) {
            return Err(INVALID_IMAGE);
        }
    }
    fn dimension(length: Option<&str>, fallback: usize) -> Result<usize, Error> {
        let Some(length) = length.map(str::trim) else {
            return Ok(fallback);
        };
        let units = [
            ("px", 1.0),
            ("cm", 96.0 / 2.54),
            ("mm", 96.0 / 25.4),
            ("in", 96.0),
            ("pt", 96.0 / 72.0),
            ("pc", 16.0),
            ("%", fallback as f64 / 100.0),
        ];
        let (number, scale) = units
            .iter()
            .find_map(|&(unit, scale)| length.strip_suffix(unit).map(|number| (number, scale)))
            .unwrap_or((length, 1.0));
        let pixels = number.parse::<f64>().map_err(|_| INVALID_IMAGE)? * scale;
        if !(0.0..=IMAGES.max_dimension as f64).contains(&pixels) || pixels == 0.0 {
            return Err(INVALID_IMAGE);
        }
        Ok(pixels.ceil() as usize)
    }
    Ok(ImageSize {
        width: dimension(svg.attribute("width"), 300)?,
        height: dimension(svg.attribute("height"), 150)?,
    })
}

fn target(id: &str, ids: &HashSet<&str>) -> bool {
    ids.contains(id)
        || id
            .strip_prefix("raqsh-card-")
            .or_else(|| id.strip_prefix("raqsh-edge-"))
            .and_then(|id| Id::parse_str(id).ok())
            .is_some()
}

fn optional_target(value: &Value, ids: &HashSet<&str>) -> bool {
    value.is_null() || value.as_str().is_some_and(|id| target(id, ids))
}

pub(super) fn restore_saved(elements: &mut Vec<Value>, files: &mut BTreeMap<String, Value>) {
    let mut pixels = 0;
    files.retain(|id, file| {
        if !scene_id(id) || file["id"].as_str() != Some(id.as_str()) {
            return false;
        }
        let Some(mime) = file["mimeType"].as_str() else {
            return false;
        };
        let Some(data) = file["dataURL"].as_str() else {
            return false;
        };
        let Ok(size) = validate_image(mime, data) else {
            return false;
        };
        let next = pixels + size.width * size.height;
        if next > max_scene_pixels() {
            return false;
        }
        pixels = next;
        true
    });
    let element_ids: Vec<_> = elements
        .iter()
        .filter_map(|element| element["id"].as_str().map(str::to_owned))
        .collect();
    let ids: HashSet<_> = element_ids.iter().map(String::as_str).collect();
    // Drop unsupported elements before repairing other elements' references to them.
    elements.retain_mut(|element| {
        if !element.is_object() {
            return false;
        }
        if element["link"]
            .as_str()
            .is_some_and(|link| !safe_link(link))
        {
            element["link"] = Value::Null;
        }
        repair_targets(element, &ids);
        validate_elements(std::slice::from_ref(element), files, &ids).is_ok()
    });
    let remaining: Vec<_> = elements
        .iter()
        .filter_map(|element| element["id"].as_str().map(str::to_owned))
        .collect();
    let ids = remaining.iter().map(String::as_str).collect();
    for element in elements {
        repair_targets(element, &ids);
    }
}

fn repair_targets(element: &mut Value, ids: &HashSet<&str>) {
    for property in ["frameId", "containerId"] {
        if !optional_target(&element[property], ids) {
            element[property] = Value::Null;
        }
    }
    for property in ["startBinding", "endBinding"] {
        if !element[property].is_null()
            && !element[property]["elementId"]
                .as_str()
                .is_some_and(|id| target(id, ids))
        {
            element[property] = Value::Null;
        }
    }
    if let Some(bindings) = element
        .get_mut("boundElements")
        .and_then(Value::as_array_mut)
    {
        bindings.retain(|binding| binding["id"].as_str().is_some_and(|id| target(id, ids)));
    }
}

pub(super) fn validate_elements(
    elements: &[Value],
    files: &BTreeMap<String, Value>,
    ids: &HashSet<&str>,
) -> Result<(), Error> {
    let mut points = 0;
    for element in elements {
        let kind = element["type"].as_str().ok_or(INVALID_ELEMENT)?;
        if !matches!(
            kind,
            "rectangle"
                | "diamond"
                | "ellipse"
                | "arrow"
                | "line"
                | "freedraw"
                | "text"
                | "image"
                | "frame"
                | "magicframe"
        ) || !optional_target(&element["frameId"], ids)
            || !optional_target(&element["containerId"], ids)
            || (kind == "image"
                && !element["fileId"]
                    .as_str()
                    .is_some_and(|id| files.contains_key(id)))
            || (!element["groupIds"].is_null()
                && !element["groupIds"].as_array().is_some_and(|groups| {
                    groups.len() <= 64 && groups.iter().all(|id| id.as_str().is_some_and(scene_id))
                }))
            || (!element["boundElements"].is_null()
                && !element["boundElements"].as_array().is_some_and(|bindings| {
                    bindings.iter().all(|binding| {
                        binding["id"].as_str().is_some_and(|id| target(id, ids))
                            && matches!(binding["type"].as_str(), Some("arrow" | "text"))
                    })
                }))
            || element["customData"].get("raqshCard").is_some()
            || element["customData"].get("raqshEdge").is_some()
            || (!element["link"].is_null() && !element["link"].as_str().is_some_and(safe_link))
            || (kind == "text"
                && !element["text"]
                    .as_str()
                    .is_some_and(|text| text.len() <= 128 * 1024))
        {
            return Err(INVALID_ELEMENT);
        }
        for property in ["startBinding", "endBinding"] {
            let binding = &element[property];
            if !binding.is_null()
                && !binding["elementId"]
                    .as_str()
                    .is_some_and(|id| target(id, ids))
            {
                return Err(INVALID_ELEMENT);
            }
        }
        if matches!(kind, "arrow" | "line" | "freedraw") {
            let vertices = element["points"].as_array().ok_or(INVALID_ELEMENT)?;
            points += vertices.len();
            if points > 180_000
                || vertices.is_empty()
                || vertices.iter().any(|point| {
                    !point.as_array().is_some_and(|coordinates| {
                        coordinates.len() == 2
                            && coordinates.iter().all(|coordinate| {
                                coordinate
                                    .as_f64()
                                    .is_some_and(|value| value.abs() <= 10_000_000.0)
                            })
                    })
                })
            {
                return Err(INVALID_ELEMENT);
            }
        }
    }
    Ok(())
}

fn safe_link(link: &str) -> bool {
    link.len() <= 4096
        && !link
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
        && ["https://", "http://", "tauri://localhost/", "#"]
            .iter()
            .any(|prefix| link.starts_with(prefix))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_image_bytes_and_dimensions() {
        let data = |svg: &str| format!("data:image/svg+xml;base64,{}", STANDARD.encode(svg));
        let good = data(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="30"><rect width="20" height="30"/></svg>"#,
        );
        let size = validate_image("image/svg+xml", &good).unwrap();
        assert_eq!((size.width, size.height), (20, 30));
        assert!(validate_image("image/png", &good).is_err());
        assert!(
            validate_image(
                "image/svg+xml",
                &data(r#"<svg width="5000" height="5000"/>"#)
            )
            .is_err()
        );
    }

    #[test]
    fn distinguishes_legacy_recovery_from_new_scene_validation() {
        let mut elements = vec![
            json!({"id":"supported","type":"arrow","points":[[0,0],[1,1]],"frameId":"old"}),
            json!({"id":"old","type":"embeddable"}),
        ];
        let mut files = BTreeMap::new();
        assert!(
            validate_elements(&elements, &files, &HashSet::from(["supported", "old"])).is_err()
        );
        restore_saved(&mut elements, &mut files);
        assert_eq!(elements.len(), 1);
        assert!(elements[0]["frameId"].is_null());
        assert!(validate_elements(&elements, &files, &HashSet::from(["supported"])).is_ok());
    }
}
