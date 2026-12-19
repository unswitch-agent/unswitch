//! SSRF IPv4 / IPv6 classification matching `server/security/ssrf.ts`.

fn parse_ipv4(ip: &str) -> Option<[u8; 4]> {
    let mut parts = ip.split('.');
    let mut octets = [0u8; 4];
    for slot in &mut octets {
        let part = parts.next()?;
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // Reject leading zeros (Node `net.isIP` returns 0 on octal-looking IPv4 octets).
        if part.len() > 1 && part.starts_with('0') {
            return None;
        }
        let val: u16 = part.parse().ok()?;
        if val > 255 {
            return None;
        }
        *slot = val as u8;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(octets)
}

pub fn is_private_ipv4_octets(a: u8, b: u8, c: u8, _d: u8) -> bool {
    if a == 0 {
        return true; // 0.0.0.0/8 ("this" network)
    }
    if a == 10 {
        return true; // 10.0.0.0/8 (RFC 1918)
    }
    if a == 100 && (64..=127).contains(&b) {
        return true; // 100.64.0.0/10 (CGNAT)
    }
    if a == 127 {
        return true; // 127.0.0.0/8 (loopback)
    }
    if a == 169 && b == 254 {
        return true; // 169.254.0.0/16 (link-local / cloud metadata)
    }
    if a == 172 && (16..=31).contains(&b) {
        return true; // 172.16.0.0/12 (RFC 1918)
    }
    if a == 192 && b == 0 && c == 0 {
        return true; // 192.0.0.0/24 (IETF protocol)
    }
    if a == 192 && b == 0 && c == 2 {
        return true; // 192.0.2.0/24 (TEST-NET-1)
    }
    if a == 192 && b == 88 && c == 99 {
        return true; // 192.88.99.0/24 (6to4 relay)
    }
    if a == 192 && b == 168 {
        return true; // 192.168.0.0/16 (RFC 1918)
    }
    if a == 198 && (b == 18 || b == 19) {
        return true; // 198.18.0.0/15 (benchmark)
    }
    if a == 198 && b == 51 && c == 100 {
        return true; // 198.51.100.0/24 (TEST-NET-2)
    }
    if a == 203 && b == 0 && c == 113 {
        return true; // 203.0.113.0/24 (TEST-NET-3)
    }
    if a >= 224 {
        return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
    }
    false
}

fn parse_hex_group(g: &str) -> Option<u16> {
    if g.is_empty() || g.len() > 4 || !g.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u16::from_str_radix(g, 16).ok()
}

fn parse_hex_groups(part: &str, out: &mut Vec<u16>) -> bool {
    if part.is_empty() {
        return true;
    }
    for g in part.split(':') {
        match parse_hex_group(g) {
            Some(v) => out.push(v),
            None => return false,
        }
    }
    true
}

/// Parses any valid IPv6 textual form (compressed `::`, full hex, or dotted-quad tail) into 16 bytes.
pub fn parse_ipv6_bytes(ip: &str) -> Option<[u8; 16]> {
    let working_owned: String;
    let working: &str = if let Some(last_colon) = ip.rfind(':') {
        let tail = &ip[last_colon + 1..];
        if tail.contains('.') {
            if ip[..last_colon].contains('.') {
                return None;
            }
            let v4 = parse_ipv4(tail)?;
            let hi = ((v4[0] as u16) << 8) | (v4[1] as u16);
            let lo = ((v4[2] as u16) << 8) | (v4[3] as u16);
            working_owned = format!("{}{:x}:{:x}", &ip[..=last_colon], hi, lo);
            &working_owned
        } else {
            ip
        }
    } else {
        ip
    };

    if working.contains('.') {
        return None;
    }

    let halves: Vec<&str> = working.split("::").collect();
    if halves.len() > 2 {
        return None;
    }

    let mut left = Vec::with_capacity(8);
    let mut right = Vec::with_capacity(8);
    if !parse_hex_groups(halves[0], &mut left) {
        return None;
    }
    if halves.len() == 2 && !parse_hex_groups(halves[1], &mut right) {
        return None;
    }

    let mut groups = [0u16; 8];
    if halves.len() == 2 {
        let used = left.len() + right.len();
        if used >= 8 {
            return None;
        }
        let missing = 8 - used;
        let mut idx = 0;
        for &g in &left {
            groups[idx] = g;
            idx += 1;
        }
        idx += missing;
        for &g in &right {
            groups[idx] = g;
            idx += 1;
        }
    } else {
        if left.len() != 8 {
            return None;
        }
        for (i, &g) in left.iter().enumerate() {
            groups[i] = g;
        }
    }

    let mut bytes = [0u8; 16];
    for (i, &g) in groups.iter().enumerate() {
        bytes[i * 2] = (g >> 8) as u8;
        bytes[i * 2 + 1] = (g & 0xff) as u8;
    }
    Some(bytes)
}

fn is_all_zero(bytes: &[u8]) -> bool {
    bytes.iter().all(|&b| b == 0)
}

pub fn is_private_ipv6_bytes(b: &[u8; 16]) -> bool {
    // ::ffff:0:0/96 (IPv4-mapped)
    if is_all_zero(&b[0..10]) && b[10] == 0xff && b[11] == 0xff {
        return is_private_ipv4_octets(b[12], b[13], b[14], b[15]);
    }
    // ::ffff:0:0:0/96 (IPv4-translated RFC 2765)
    if is_all_zero(&b[0..8]) && b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0 {
        return true;
    }
    // ::/128 (unspecified), ::1/128 (loopback), and ::/96 (deprecated IPv4-compatible IPv6)
    if is_all_zero(&b[0..12]) {
        return true;
    }
    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b {
        if is_all_zero(&b[4..12]) {
            return true;
        }
        if b[4] == 0x00 && b[5] == 0x01 {
            return true;
        }
    }
    // 100::/64 (Discard-Only RFC 6666)
    if b[0] == 0x01 && b[1] == 0x00 && is_all_zero(&b[2..8]) {
        return true;
    }
    // 2001::/23 (IETF protocol assignments: includes Teredo 2001::/32 & benchmarking 2001:2::/48)
    if b[0] == 0x20 && b[1] == 0x01 && b[2] <= 0x01 {
        return true;
    }
    // 2001:db8::/32 (Documentation)
    if b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8 {
        return true;
    }
    // 2002::/16 (6to4)
    if b[0] == 0x20 && b[1] == 0x02 {
        return true;
    }
    // 3fff::/20 (Documentation RFC 9637)
    if b[0] == 0x3f && b[1] == 0xff && (b[2] & 0xf0) == 0x00 {
        return true;
    }
    // 5f00::/16 (SRv6 SIDs RFC 9602)
    if b[0] == 0x5f && b[1] == 0x00 {
        return true;
    }
    // fc00::/7 (Unique local)
    if (b[0] & 0xfe) == 0xfc {
        return true;
    }
    // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
    if b[0] == 0xfe && ((b[1] & 0xc0) == 0x80 || (b[1] & 0xc0) == 0xc0) {
        return true;
    }
    // ff00::/8 (Multicast)
    if b[0] == 0xff {
        return true;
    }
    false
}

/// Returns true for any loopback, private, link-local, metadata, NAT64, Teredo, 6to4, multicast, or malformed IP.
pub fn is_private_or_reserved_ip(raw_ip: &str) -> bool {
    let trimmed = raw_ip.trim().to_lowercase();
    let unbracketed = trimmed.strip_prefix('[').unwrap_or(&trimmed);
    let unbracketed = unbracketed.strip_suffix(']').unwrap_or(unbracketed);
    let ip = unbracketed.split('%').next().unwrap_or("");
    if ip.is_empty() {
        return true;
    }
    if let Some(octets) = parse_ipv4(ip) {
        return is_private_ipv4_octets(octets[0], octets[1], octets[2], octets[3]);
    }
    if let Some(bytes) = parse_ipv6_bytes(ip) {
        return is_private_ipv6_bytes(&bytes);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_ipv4_and_ipv6() {
        assert!(!is_private_or_reserved_ip("1.1.1.1"));
        assert!(!is_private_or_reserved_ip("93.184.216.34"));
        assert!(!is_private_or_reserved_ip("2606:4700::1"));
        assert!(!is_private_or_reserved_ip("[2001:4860:4860::8888]"));
        assert!(is_private_or_reserved_ip("127.0.0.1"));
        assert!(is_private_or_reserved_ip("169.254.169.254"));
        assert!(is_private_or_reserved_ip("100.64.0.1"));
        assert!(is_private_or_reserved_ip("::ffff:127.0.0.1"));
        assert!(is_private_or_reserved_ip("[::FFFF:7F00:1%en0]"));
        assert!(is_private_or_reserved_ip("64:ff9b::1.1.1.1"));
        assert!(is_private_or_reserved_ip("01.1.1.1"));
        assert!(is_private_or_reserved_ip("not-an-ip"));
    }

    #[test]
    fn core_boundary_matrix() {
        // IPv4 boundaries covering every branch of is_private_ipv4_octets.
        for (a, b, c, d, expected) in [
            (0, 1, 2, 3, true),
            (1, 1, 1, 1, false),
            (10, 0, 0, 1, true),
            (11, 0, 0, 1, false),
            (100, 63, 255, 255, false),
            (100, 64, 0, 0, true),
            (100, 127, 255, 255, true),
            (100, 128, 0, 0, false),
            (127, 0, 0, 1, true),
            (169, 253, 1, 1, false),
            (169, 254, 0, 1, true),
            (169, 255, 1, 1, false),
            (172, 15, 255, 255, false),
            (172, 16, 0, 0, true),
            (172, 31, 255, 255, true),
            (172, 32, 0, 0, false),
            (192, 0, 0, 1, true),
            (192, 0, 1, 1, false),
            (192, 0, 2, 1, true),
            (192, 0, 3, 1, false),
            (192, 1, 0, 1, false),
            (192, 88, 98, 1, false),
            (192, 88, 99, 1, true),
            (192, 88, 100, 1, false),
            (192, 167, 1, 1, false),
            (192, 168, 0, 1, true),
            (192, 169, 1, 1, false),
            (198, 17, 1, 1, false),
            (198, 18, 0, 1, true),
            (198, 19, 255, 255, true),
            (198, 20, 0, 1, false),
            (198, 51, 99, 1, false),
            (198, 51, 100, 1, true),
            (198, 51, 101, 1, false),
            (203, 0, 112, 1, false),
            (203, 0, 113, 1, true),
            (203, 0, 114, 1, false),
            (203, 1, 113, 1, false),
            (223, 255, 255, 255, false),
            (224, 0, 0, 1, true),
            (255, 255, 255, 255, true),
        ] {
            assert_eq!(
                is_private_ipv4_octets(a, b, c, d),
                expected,
                "{a}.{b}.{c}.{d}"
            );
        }

        // IPv6 boundaries covering every branch of is_private_ipv6_bytes.
        for (ip, expected) in [
            ("::", true),
            ("::1", true),
            ("::2", true),
            ("::ffff:1.1.1.1", false),
            ("::ffff:10.0.0.1", true),
            ("1::ffff:10.0.0.1", false),
            ("::feff:10.0.0.1", false),
            ("::fffe:10.0.0.1", false),
            ("::ffff:0:0:1", true),
            ("::ffff:1:0:1", false),
            ("::ffff:100:0:1", false),
            ("::fffe:0:0:1", false),
            ("::1:ffff:0:0:1", false),
            ("1::", false),
            ("64:ff9b::1", true),
            ("64:ff9b:1::1", true),
            ("64:ff9b:2::1", false),
            ("64:ff9a::1", false),
            ("64:ff9c::1", false),
            ("65:ff9b::1", false),
            ("100::1", true),
            ("100:0:0:0:1::1", true),
            ("100:1::1", false),
            ("101::1", false),
            ("2001:0::1", true),
            ("2001:1ff::1", true),
            ("2001:200::1", false),
            ("2001:db8::1", true),
            ("2001:db9::1", false),
            ("2001:cb8::1", false),
            ("2002::1", true),
            ("2003::1", false),
            ("2102::1", false),
            ("3fff:0fff::1", true),
            ("3fff:1000::1", false),
            ("3ffe::1", false),
            ("3eff::1", false),
            ("5f00::1", true),
            ("5f01::1", false),
            ("5e00::1", false),
            ("fc00::1", true),
            ("fd00::1", true),
            ("fb00::1", false),
            ("fe80::1", true),
            ("febf::1", true),
            ("fec0::1", true),
            ("feff::1", true),
            ("fe7f::1", false),
            ("fdff:ffff::1", true),
            ("ff00::1", true),
            ("2606:4700::1", false),
        ] {
            let bytes = parse_ipv6_bytes(ip).unwrap_or_else(|| panic!("invalid fixture {ip}"));
            assert_eq!(is_private_ipv6_bytes(&bytes), expected, "{ip}");
        }
    }
}
