//! [INPUT]: Physical wall clock milliseconds and peer device identifiers.
//! [OUTPUT]: Hybrid Logical Clock (HLC) total ordering, clock tick/observe, and LWW<T> wrapper.
//! [POS]: Clock foundation for conflict-free deterministic merging across devices with skewed system clocks.
//! [PROTOCOL]: Update this header on change, then check AGENTS.md

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hlc {
    #[serde(default)]
    pub wall_ms: u64,
    #[serde(default)]
    pub counter: u32,
    #[serde(default)]
    pub device_id: String,
}

impl Hlc {
    pub fn zero() -> Self {
        Self::default()
    }

    pub fn new(wall_ms: u64, counter: u32, device_id: impl Into<String>) -> Self {
        Self {
            wall_ms,
            counter,
            device_id: device_id.into(),
        }
    }

    /// Promote a legacy millisecond timestamp (from v1 sync data) into an HLC.
    pub fn from_legacy_ms(ms: i64) -> Self {
        if ms <= 0 {
            Self::zero()
        } else {
            Self {
                wall_ms: ms as u64,
                counter: 0,
                device_id: String::new(),
            }
        }
    }

    pub fn is_zero(&self) -> bool {
        self.wall_ms == 0 && self.counter == 0 && self.device_id.is_empty()
    }

    pub fn as_ms(&self) -> i64 {
        self.wall_ms.min(i64::MAX as u64) as i64
    }

    /// Returns a human-readable compact representation `wall_ms:counter:device_short`.
    pub fn to_compact_string(&self) -> String {
        let short = if self.device_id.len() > 8 {
            &self.device_id[..8]
        } else {
            &self.device_id
        };
        format!("{}:{}:{short}", self.wall_ms, self.counter)
    }
}

impl Ord for Hlc {
    fn cmp(&self, other: &Self) -> Ordering {
        self.wall_ms
            .cmp(&other.wall_ms)
            .then_with(|| self.counter.cmp(&other.counter))
            .then_with(|| self.device_id.cmp(&other.device_id))
    }
}

impl PartialOrd for Hlc {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HlcClock {
    pub device_id: String,
    #[serde(default)]
    pub last_wall_ms: u64,
    #[serde(default)]
    pub last_counter: u32,
}

impl HlcClock {
    pub fn new(device_id: impl Into<String>) -> Self {
        Self {
            device_id: device_id.into(),
            last_wall_ms: 0,
            last_counter: 0,
        }
    }

    pub fn last(&self) -> Hlc {
        Hlc::new(self.last_wall_ms, self.last_counter, self.device_id.clone())
    }

    /// Advance the clock for a local event.
    pub fn tick(&mut self, now_ms: u64) -> Hlc {
        if now_ms > self.last_wall_ms {
            self.last_wall_ms = now_ms;
            self.last_counter = 0;
        } else {
            self.last_counter = self.last_counter.saturating_add(1);
        }
        self.last()
    }

    /// Advance the clock after observing a remote HLC so future local events strictly follow it.
    pub fn observe(&mut self, remote: &Hlc, now_ms: u64) -> Hlc {
        let max_wall = now_ms.max(self.last_wall_ms).max(remote.wall_ms);
        if max_wall == self.last_wall_ms && max_wall == remote.wall_ms {
            self.last_counter = self.last_counter.max(remote.counter).saturating_add(1);
        } else if max_wall == self.last_wall_ms {
            self.last_counter = self.last_counter.saturating_add(1);
        } else if max_wall == remote.wall_ms {
            self.last_counter = remote.counter.saturating_add(1);
        } else {
            self.last_counter = 0;
        }
        self.last_wall_ms = max_wall;
        self.last()
    }

    /// Advance when updating a field if `legacy_ms` exceeds the current clock.
    pub fn observe_ms(&mut self, legacy_ms: u64) {
        if legacy_ms > self.last_wall_ms {
            self.last_wall_ms = legacy_ms;
            self.last_counter = 0;
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lww<T> {
    pub value: T,
    #[serde(default)]
    pub hlc: Hlc,
}

impl<T> Lww<T> {
    pub fn new(value: T, hlc: Hlc) -> Self {
        Self { value, hlc }
    }
}

pub fn merge_lww<T: Clone>(a: &Lww<T>, b: &Lww<T>) -> Lww<T> {
    if b.hlc > a.hlc {
        b.clone()
    } else {
        a.clone()
    }
}
