//! Cheap header checks for ordinary Immich previews. Unknown containers and
//! less common variants go through Pillow. Cleanup always needs a real decode.
fn jpeg(data: &[u8]) -> Option<(u16, u16)> {
    if !data.starts_with(b"\xff\xd8") || !data.ends_with(b"\xff\xd9") {
        return None;
    }
    let mut rest = &data[2..data.len() - 2];
    let mut size = None;
    for _ in 0..128 {
        let [0xff, marker, a, b, ..] = *rest else {
            return None;
        };
        let len = usize::from(u16::from_be_bytes([a, b]));
        let part = rest.get(4..2 + len)?;
        match marker {
            0xc0 | 0xc2 if size.is_none() => {
                let [8, h1, h2, w1, w2, channels @ (1 | 3), ..] = *part else {
                    return None;
                };
                if part.len() != 6 + usize::from(channels) * 3 {
                    return None;
                }
                size = Some((u16::from_be_bytes([w1, w2]), u16::from_be_bytes([h1, h2])));
            }
            0xda => {
                let count = *part.first()?;
                if !(1..=3).contains(&count)
                    || part.len() != 4 + 2 * usize::from(count)
                    || rest.len() <= 2 + len
                {
                    return None;
                }
                return size;
            }
            0xdb | 0xc4 | 0xdd | 0xe0..=0xef | 0xfe => {}
            _ => return None,
        }
        rest = &rest[2 + len..];
    }
    None
}

fn webp(data: &[u8]) -> Option<(u16, u16)> {
    if data.len() < 26
        || !data.starts_with(b"RIFF")
        || &data[8..12] != b"WEBP"
        || u32::from_le_bytes(data[4..8].try_into().ok()?) as usize != data.len() - 8
    {
        return None;
    }
    let n = u32::from_le_bytes(data[16..20].try_into().ok()?) as usize;
    if n + (n & 1) != data.len() - 20 {
        return None;
    }
    let frame = data.get(20..20 + n)?;
    match &data[12..16] {
        b"VP8 " if n > 10 && frame[0] & 1 == 0 && frame[3..6] == [0x9d, 1, 0x2a] => {
            let dim = |i| u16::from_le_bytes([frame[i], frame[i + 1]]) & 0x3fff;
            Some((dim(6), dim(8)))
        }
        b"VP8L" if n > 5 && frame[0] == 0x2f && frame[4] >> 5 == 0 => {
            let bits = u32::from_le_bytes(frame[1..5].try_into().ok()?);
            Some((
                (bits & 0x3fff) as u16 + 1,
                ((bits >> 14) & 0x3fff) as u16 + 1,
            ))
        }
        _ => None,
    }
}

fn kind(data: &[u8]) -> u8 {
    let (mime, dims) = if data.starts_with(b"RIFF") {
        (2, webp(data))
    } else {
        (1, jpeg(data))
    };
    match dims {
        Some((w, h)) if w > 0 && h > 0 && u32::from(w) * u32::from(h) <= 16_000_000 => mime,
        _ => 0,
    }
}

/// # Safety
/// The caller holds a Python bytes reference for this entire synchronous call.
/// No pointer is stored or used after returning.
#[no_mangle]
pub unsafe extern "C" fn zzs_thumbnail_kind(ptr: *const u8, len: usize) -> u8 {
    if ptr.is_null() || !(4..=16 * 1024 * 1024).contains(&len) {
        return 0;
    }
    kind(unsafe { std::slice::from_raw_parts(ptr, len) })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_complete_bounded_headers_take_the_fast_path() {
        let mut jpg = b"\xff\xd8\xff\xc0\x00\x0b\x08\x00\x05\x00\x06\x01\x01\x11\x00\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00\x55\xff\xd9".to_vec();
        assert_eq!(kind(&jpg), 1);
        for n in 0..jpg.len() {
            assert_eq!(kind(&jpg[..n]), 0);
        }
        jpg[7..11].fill(0xff);
        assert_eq!(kind(&jpg), 0);
        let web = b"RIFF\x12\0\0\0WEBPVP8L\x06\0\0\0\x2f\0\0\0\0\x11";
        assert_eq!(kind(web), 2);
        for n in 0..web.len() {
            assert_eq!(kind(&web[..n]), 0);
        }
    }
}
