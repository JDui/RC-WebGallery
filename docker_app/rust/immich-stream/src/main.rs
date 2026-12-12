//! Stream a single Immich JSON array into compact JSON lines, one group at a time.
//! No network, API key, or library path arguments. The caller checks the exit
//! status before using any output, including when a trailing record is invalid.
use serde::de::{Error, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use std::io::{self, BufReader, BufWriter, Read, Write};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Asset {
    id: String,
    library_id: Option<String>,
    visibility: Option<String>,
    original_path: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    is_trashed: Option<bool>,
    is_offline: Option<bool>,
    is_edited: Option<bool>,
    is_archived: Option<bool>,
    live_photo_video_id: Option<String>,
    is_favorite: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct Group {
    assets: Vec<Asset>,
}

struct Groups<W>(W);

impl<'de, W: Write> Visitor<'de> for Groups<W> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a list of Immich asset groups")
    }

    fn visit_seq<S: SeqAccess<'de>>(mut self, mut seq: S) -> Result<(), S::Error> {
        while let Some(group) = seq.next_element::<Group>()? {
            if group.assets.iter().any(|a| a.id.is_empty()) {
                return Err(S::Error::custom("missing asset id"));
            }
            serde_json::to_writer(&mut self.0, &group).map_err(S::Error::custom)?;
            self.0.write_all(b"\n").map_err(S::Error::custom)?;
        }
        self.0.flush().map_err(S::Error::custom)
    }
}

fn project(input: impl Read, output: impl Write) -> serde_json::Result<()> {
    let mut json = serde_json::Deserializer::from_reader(BufReader::new(input));
    json.deserialize_seq(Groups(BufWriter::new(output)))?;
    json.end()
}

fn main() {
    if project(io::stdin().lock(), io::stdout().lock()).is_err() {
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_groups_preserves_safety_flags_and_discards_exif() {
        let mut out = Vec::new();
        let input = r#"[{"assets":[{"id":"a","originalPath":"/zzs/山.jpg","isFavorite":true,
            "isOffline":true,"isTrashed":true,"isArchived":true,"isEdited":true,
            "livePhotoVideoId":"live","exifInfo":{"description":"unused"}}]},{"assets":[]}]"#;
        project(input.as_bytes(), &mut out).unwrap();
        let mut lines = out.split(|&b| b == b'\n');
        let group: serde_json::Value = serde_json::from_slice(lines.next().unwrap()).unwrap();
        let a = &group["assets"][0];
        assert_eq!(a["originalPath"], "/zzs/山.jpg");
        assert_eq!(a["livePhotoVideoId"], "live");
        for key in [
            "isFavorite",
            "isOffline",
            "isTrashed",
            "isArchived",
            "isEdited",
        ] {
            assert_eq!(a[key], true);
        }
        assert!(a.get("exifInfo").is_none());
        assert_eq!(lines.next().unwrap(), br#"{"assets":[]}"#);
    }

    #[test]
    fn incomplete_or_ambiguous_responses_fail_closed() {
        for input in [
            "{}",
            "[] false",
            r#"[{"assets":[]}"#,
            r#"[{"assets":[{}]}]"#,
            r#"[{"assets":[{"id":"a","isOffline":"false"}]}]"#,
        ] {
            assert!(project(input.as_bytes(), io::sink()).is_err());
        }
    }
}
