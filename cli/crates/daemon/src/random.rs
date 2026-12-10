//! Random ids and shuffling.

/// A version 4 UUID.
pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|b| format!("{b:02x}")).collect();
    let parts = [
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    ];
    parts.join("-")
}

pub(crate) fn shuffle<T>(items: &mut [T]) {
    for i in (1..items.len()).rev() {
        let mut b = [0u8; 8];
        fill(&mut b);
        items.swap(i, (u64::from_le_bytes(b) % (i as u64 + 1)) as usize);
    }
}

fn fill(b: &mut [u8]) {
    getrandom::fill(b).expect("the system has a random source");
}
