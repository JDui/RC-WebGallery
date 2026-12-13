//! Main process only. Python retains ownership of managed objects. We control
//! glibc's free pages and admission to compressed Immich download buffers.
mod thumbnail;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

const MIB: u64 = 1024; // all sizes below are in KiB
const NORMAL: u64 = 48 * MIB;
const PRESSURE: u64 = 24 * MIB;
static RESERVED: AtomicU64 = AtomicU64::new(0);
static CAP: AtomicU64 = AtomicU64::new(NORMAL);

extern "C" {
    fn malloc_trim(pad: usize) -> i32;
    fn mallopt(param: i32, value: i32) -> i32;
}

#[repr(C)]
#[derive(Default)]
pub struct Sample {
    rss: u64,
    anon: u64,
    peak: u64,
    container: u64,
    container_anon: u64,
    container_file: u64,
    inactive_file: u64,
    reserved: u64,
    budget: u64,
}

fn number(path: &str) -> Option<u64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

fn fields(path: &str, mut receive: impl FnMut(&str, u64)) {
    if let Ok(text) = fs::read_to_string(path) {
        for line in text.lines() {
            let mut parts = line.split_ascii_whitespace();
            if let (Some(name), Some(value)) = (parts.next(), parts.next()) {
                if let Ok(n) = value.parse() {
                    receive(name, n);
                }
            }
        }
    }
}

#[no_mangle]
pub extern "C" fn zzs_sample() -> Sample {
    let mut s = Sample::default();
    fields("/proc/self/status", |name, n| match name {
        "VmRSS:" => s.rss = n,
        "RssAnon:" => s.anon = n,
        "VmHWM:" => s.peak = n,
        _ => {}
    });
    let (total, stat) = match number("/sys/fs/cgroup/memory.current") {
        Some(n) => (n, "/sys/fs/cgroup/memory.stat"),
        None => (
            number("/sys/fs/cgroup/memory/memory.usage_in_bytes").unwrap_or(0),
            "/sys/fs/cgroup/memory/memory.stat",
        ),
    };
    s.container = total / 1024;
    fields(stat, |name, n| match name {
        "anon" | "total_rss" => s.container_anon = n / 1024,
        "file" | "total_cache" => s.container_file = n / 1024,
        "inactive_file" | "total_inactive_file" => s.inactive_file = n / 1024,
        _ => {}
    });
    s.reserved = RESERVED.load(Ordering::Relaxed);
    s.budget = CAP.load(Ordering::Relaxed);
    s
}

#[no_mangle]
pub extern "C" fn zzs_init() {
    // glibc M_ARENA_MAX. No inherited environment variables for browser workers.
    unsafe {
        mallopt(-8, 2);
    }
}

#[no_mangle]
pub extern "C" fn zzs_reserve(kib: u64) -> bool {
    RESERVED
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |used| {
            used.checked_add(kib)
                .filter(|n| *n <= CAP.load(Ordering::Acquire))
        })
        .is_ok()
}

#[no_mangle]
pub extern "C" fn zzs_release(kib: u64) {
    let _ = RESERVED.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| n.checked_sub(kib));
}

#[derive(Default)]
struct Policy {
    low: Option<u64>,
    last_trim: Option<Instant>,
    last_busy: Option<u64>,
}

impl Policy {
    fn plan(&mut self, anon: u64, quiet: bool, now: Instant) -> u8 {
        if anon == 0 {
            return 0;
        }
        let pressure = anon >= 160 * MIB;
        if let Some(low) = &mut self.low {
            *low = (*low).min(anon);
        }
        if let Some(low) = &mut self.last_busy {
            *low = (*low).min(anon);
        }
        let elapsed = self
            .last_trim
            .map_or(u64::MAX, |at| now.duration_since(at).as_secs());
        // Never run cyclic GC during active browsing. Allow a subsequent idle
        // collection even when a busy trim did not return any anonymous pages.
        if quiet
            && anon >= 80 * MIB
            && elapsed >= 30
            && self.low.is_none_or(|n| anon >= n + 8 * MIB)
        {
            return 2;
        }
        if !quiet
            && pressure
            && elapsed >= 20
            && self.last_busy.is_none_or(|n| anon >= n + 16 * MIB)
        {
            return 1;
        }
        0
    }

    fn record(&mut self, after: u64, mode: u8, now: Instant) {
        self.last_trim = Some(now);
        if after != 0 {
            self.last_busy = Some(after);
            if mode == 2 {
                self.low = Some(after);
            }
        }
    }
}

static POLICY: Mutex<Policy> = Mutex::new(Policy {
    low: None,
    last_trim: None,
    last_busy: None,
});

#[no_mangle]
pub extern "C" fn zzs_plan(anon: u64, quiet: bool) -> u8 {
    if anon >= 160 * MIB {
        CAP.store(PRESSURE, Ordering::Release);
    } else if anon < 128 * MIB {
        CAP.store(NORMAL, Ordering::Release);
    }
    POLICY.lock().unwrap().plan(anon, quiet, Instant::now())
}

#[no_mangle]
pub extern "C" fn zzs_trim(mode: u8) -> u64 {
    unsafe {
        malloc_trim(0);
    }
    let after = zzs_sample().anon;
    POLICY.lock().unwrap().record(after, mode, Instant::now());
    after
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn active_trim_does_not_consume_idle_collection() {
        let mut policy = Policy::default();
        let t = Instant::now();
        let size = 180 * MIB;
        assert_eq!(policy.plan(size, false, t), 1);
        policy.record(size, 1, t);
        assert_eq!(policy.plan(size, true, t + Duration::from_secs(20)), 0);
        let later = t + Duration::from_secs(30);
        assert_eq!(policy.plan(size, false, later), 0);
        assert_eq!(policy.plan(size, true, later), 2);
        policy.record(100 * MIB, 2, later);
        let next = later + Duration::from_secs(30);
        assert_eq!(policy.plan(104 * MIB, true, next), 0);
        assert_eq!(policy.plan(108 * MIB, true, next), 2);
    }

    #[test]
    fn shrinking_the_budget_never_evicts_an_active_transfer() {
        assert!(zzs_reserve(32 * MIB));
        zzs_plan(180 * MIB, false);
        assert!(!zzs_reserve(8 * MIB));
        zzs_release(32 * MIB);
        assert!(zzs_reserve(16 * MIB));
        assert!(zzs_reserve(8 * MIB));
        assert!(!zzs_reserve(8 * MIB));
        zzs_release(24 * MIB);
        zzs_plan(100 * MIB, true);
        assert_eq!(zzs_sample().reserved, 0);
        assert_eq!(zzs_sample().budget, NORMAL);
    }
}
