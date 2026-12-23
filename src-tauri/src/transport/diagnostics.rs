//! What a tester can copy out of the app. Every field is a fixed name or a bounded number, so no
//! URL, script, address, amount, transaction id, key, relay name or anything a person typed has a
//! way in.
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

/// A connect or a relay socket slower than this is worth an entry of its own.
pub(super) const SLOW: Duration = Duration::from_secs(3);
const MAX_ENTRIES: usize = 2_000;
const KEPT_ENTRIES: usize = 400;
const COUNTERS_EVERY: Duration = Duration::from_secs(60);
const MAX_FILE: u64 = 256 * 1024;
/// A sleep counts towards the distance from the start, but only this far beyond the clock that
/// stands still, so the distance stays a distance.
const SLEPT_AT_MOST: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    Phase,
    Start,
    Relay,
    Connect,
    Retry,
    Cut,
    Away,
    Counters,
}

impl Step {
    fn name(self) -> &'static str {
        match self {
            Self::Phase => "phase",
            Self::Start => "start",
            Self::Relay => "relay",
            Self::Connect => "connect",
            Self::Retry => "retry",
            Self::Cut => "cut",
            Self::Away => "away",
            Self::Counters => "counters",
        }
    }
}

struct Entry {
    since_start_ms: u64,
    monotonic_ms: u64,
    foreground: bool,
    purpose: &'static str,
    step: Step,
    duration_ms: u64,
    result: &'static str,
    value: i64,
}

impl Entry {
    fn line(&self) -> String {
        self.written(
            self.since_start_ms.to_string(),
            self.monotonic_ms.to_string(),
        )
    }

    /// Without its two distances from the start: what is kept on disk is the step, how long it
    /// took and how it ended, and nothing more.
    fn kept(&self) -> String {
        self.written("-".to_owned(), "-".to_owned())
    }

    fn written(&self, since_start: String, monotonic: String) -> String {
        format!(
            "{:>9} {:>9} {} {} {} {} {}ms {}",
            since_start,
            monotonic,
            if self.foreground { "fg" } else { "bg" },
            self.purpose,
            self.step.name(),
            self.result,
            self.duration_ms,
            self.value
        )
    }
}

/// The shape of an entry of our own: only a line of this shape comes back from the previous run.
fn ours(line: &str) -> bool {
    let fields: Vec<&str> = line.split(' ').filter(|field| !field.is_empty()).collect();
    let digits = |field: &str, most: usize| {
        !field.is_empty() && field.len() <= most && field.bytes().all(|byte| byte.is_ascii_digit())
    };
    let word = |field: &str| {
        !field.is_empty()
            && field.len() <= 24
            && field
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
    };
    let distance = |field: &str| field == "-" || digits(field, 10);
    fields.len() == 8
        && distance(fields[0])
        && distance(fields[1])
        && matches!(fields[2], "fg" | "bg")
        && word(fields[3])
        && word(fields[4])
        && word(fields[5])
        && fields[6]
            .strip_suffix("ms")
            .is_some_and(|ms| digits(ms, 10))
        && digits(fields[7].strip_prefix('-').unwrap_or(fields[7]), 10)
}

#[derive(Default)]
struct Counters {
    connects: u64,
    failures: u64,
    slow: u64,
    relays: u64,
    relay_failures: u64,
    cuts: u64,
}

struct State {
    /// Taken from the clock that counts a sleep. Entries carry the distance from it and no
    /// absolute time, here or on disk.
    started_wall: SystemTime,
    entries: VecDeque<Entry>,
    /// Under the same lock as the entries, so clearing the log leaves nothing of either run.
    previous: String,
    counters: Counters,
    counted: Instant,
    foreground: bool,
    relay_ms: Option<u64>,
    relay_opened: Option<bool>,
    circuit_ms: i32,
    cleared: Option<Instant>,
}

impl State {
    /// A step that began before the log was cleared belongs to the wallet that has left.
    fn left_behind(&self, took: Duration) -> bool {
        self.cleared.is_some_and(|at| took > at.elapsed())
    }
}

pub(super) struct Diagnostics {
    started: Instant,
    file: Option<PathBuf>,
    state: Mutex<State>,
}

impl Diagnostics {
    pub(super) fn new(file: Option<PathBuf>) -> Arc<Self> {
        let previous = file
            .as_ref()
            .filter(|path| {
                std::fs::metadata(path).is_ok_and(|data| data.is_file() && data.len() <= MAX_FILE)
            })
            .and_then(|path| std::fs::read_to_string(path).ok())
            .map(|text| {
                text.lines()
                    .filter(|line| ours(line))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        // Replaced, never appended, and only where one already is.
        if let Some(path) = file.as_ref().filter(|path| path.exists()) {
            let _ = std::fs::write(path, "");
        }
        Arc::new(Self {
            started: Instant::now(),
            file,
            state: Mutex::new(State {
                started_wall: SystemTime::now(),
                entries: VecDeque::new(),
                previous,
                counters: Counters::default(),
                counted: Instant::now(),
                foreground: true,
                relay_ms: None,
                relay_opened: None,
                circuit_ms: 0,
                cleared: None,
            }),
        })
    }

    fn record(
        &self,
        purpose: &'static str,
        step: Step,
        result: &'static str,
        duration: Duration,
        value: i64,
    ) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if state.left_behind(duration) {
            return;
        }
        self.push(&mut state, purpose, step, result, duration, value);
        self.counted(&mut state);
    }

    fn counted(&self, state: &mut State) {
        if state.counted.elapsed() < COUNTERS_EVERY {
            return;
        }
        state.counted = Instant::now();
        // Under the same lock: a log cleared in between would get its counts back.
        let counters = std::mem::take(&mut state.counters);
        for (result, count) in [
            ("minute", counters.connects),
            ("failed", counters.failures),
            ("slow", counters.slow),
            ("relays", counters.relays),
            ("relay-failed", counters.relay_failures),
            ("cuts", counters.cuts),
        ] {
            self.push(state, "host", Step::Counters, result, Duration::ZERO, count as i64);
        }
        self.write(state);
    }

    fn push(
        &self,
        state: &mut State,
        purpose: &'static str,
        step: Step,
        result: &'static str,
        duration: Duration,
        value: i64,
    ) {
        let monotonic = self.started.elapsed();
        let entry = Entry {
            since_start_ms: SystemTime::now()
                .duration_since(state.started_wall)
                .unwrap_or_default()
                .min(monotonic + SLEPT_AT_MOST)
                .as_millis() as u64,
            monotonic_ms: monotonic.as_millis() as u64,
            foreground: state.foreground,
            purpose,
            step,
            duration_ms: duration.as_millis() as u64,
            result,
            value,
        };
        if state.entries.len() >= MAX_ENTRIES {
            state.entries.pop_front();
        }
        state.entries.push_back(entry);
    }

    /// The last entries of this run, so the next start still has them after the system closed the
    /// app without warning. Never its own folder: a session that writes no Tor storage leaves none.
    pub(super) fn keep(&self) {
        if let Ok(state) = self.state.lock() {
            self.write(&state);
        }
    }

    fn write(&self, state: &State) {
        let Some(path) = self.file.as_ref().filter(|_| !state.entries.is_empty()) else {
            return;
        };
        let kept: Vec<String> = state
            .entries
            .iter()
            .skip(state.entries.len().saturating_sub(KEPT_ENTRIES))
            .map(Entry::kept)
            .collect();
        let _ = std::fs::write(path, kept.join("\n"));
    }

    /// A wallet that leaves the device takes the log with it, in memory and on disk. Held under
    /// the state lock, so no entry kept at the same moment writes the file back.
    pub(super) fn clear(&self) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "connection log unavailable".to_owned())?;
        state.entries.clear();
        state.previous = String::new();
        state.counters = Counters::default();
        state.relay_ms = None;
        state.relay_opened = None;
        state.cleared = Some(Instant::now());
        let Some(path) = &self.file else {
            return Ok(());
        };
        match std::fs::remove_file(path) {
            // A file another program has open cannot be removed, but emptied it says as little.
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                std::fs::write(path, "")
                    .map_err(|_| "The saved connection log could not be removed.".to_owned())
            }
            _ => Ok(()),
        }
    }

    #[cfg(test)]
    pub(super) fn pretend_a_minute_passed_with(&self, connects: u64) {
        let mut state = self.state.lock().unwrap();
        state.counted = Instant::now().checked_sub(COUNTERS_EVERY).unwrap();
        state.counters.connects = connects;
    }

    #[cfg(test)]
    pub(super) fn pretend_the_app_started(&self, at: SystemTime) {
        if let Ok(mut state) = self.state.lock() {
            state.started_wall = at;
        }
    }

    pub(super) fn foreground(&self, value: bool) {
        if let Ok(mut state) = self.state.lock() {
            state.foreground = value;
        }
    }

    pub(super) fn circuit_timeout(&self, ms: i32) {
        if let Ok(mut state) = self.state.lock() {
            state.circuit_ms = ms;
            state.relay_ms = None;
        }
    }

    pub(super) fn phase(&self, phase: &'static str, cause: &'static str) {
        self.record(cause, Step::Phase, phase, Duration::ZERO, 0);
    }

    pub(super) fn start(
        &self,
        result: &'static str,
        percent: i64,
        blockage: &'static str,
        took: Duration,
    ) {
        self.record(blockage, Step::Start, result, took, percent);
    }

    pub(super) fn relay(&self, duration: Duration, result: &'static str) {
        let open = result == "open";
        let Some(mut state) = self.state.lock().ok().filter(|state| !state.left_behind(duration))
        else {
            return;
        };
        state.counters.relays += 1;
        if open {
            // The first one, not the latest: it is the number the head holds against the limit.
            state.relay_ms.get_or_insert(duration.as_millis() as u64);
        } else {
            state.counters.relay_failures += 1;
        }
        // An outage dials hundreds of times and every one of them fails, which would push
        // everything else out of the log, so only the turn from one kind to the other is written.
        if state.relay_opened.replace(open) != Some(open) || (open && duration >= SLOW) {
            self.push(&mut state, "relay", Step::Relay, result, duration, 0);
        }
        self.counted(&mut state);
    }

    pub(super) fn connect(&self, purpose: &'static str, duration: Duration, result: &'static str) {
        let slow = duration >= SLOW;
        if let Some(mut state) = self.state.lock().ok().filter(|state| !state.left_behind(duration)) {
            state.counters.connects += 1;
            if result != "open" {
                state.counters.failures += 1;
            }
            if slow {
                state.counters.slow += 1;
            }
        }
        if slow || result != "open" {
            self.record(purpose, Step::Connect, result, duration, 0);
        }
    }

    pub(super) fn retry(&self, purpose: &'static str, result: &'static str) {
        self.record(purpose, Step::Retry, result, Duration::ZERO, 0);
    }

    pub(super) fn cut(&self, cause: &'static str, sockets: i64) {
        if let Ok(mut state) = self.state.lock() {
            state.counters.cuts += 1;
        }
        self.record(cause, Step::Cut, "cut", Duration::ZERO, sockets);
    }

    pub(super) fn away(&self, away: Duration, result: &'static str) {
        self.record("host", Step::Away, result, away, 0);
    }

    /// Both names are fixed words the host owns, so the head cannot carry anything a person typed.
    pub(super) fn report(&self, phase: &'static str, mode: &'static str, generation: u64) -> String {
        let Ok(state) = self.state.lock() else {
            return "diagnostics unavailable".into();
        };
        let relay = state
            .relay_ms
            .map_or("not measured".to_owned(), |ms| format!("{ms} ms"));
        let trap = state
            .relay_ms
            .is_some_and(|ms| i64::from(state.circuit_ms) > 0 && ms as i64 > i64::from(state.circuit_ms));
        let limit = match state.circuit_ms {
            0 => "not set yet".to_owned(),
            ms => format!("{ms} ms"),
        };
        let head = format!(
            "mode {mode} phase {phase} generation {generation}\ncircuit limit {limit} · first relay {relay}{}\nentries {} · previous run {}",
            if trap { " · FIRST RELAY SLOWER THAN THE CIRCUIT LIMIT" } else { "" },
            state.entries.len(),
            state.previous.lines().count()
        );
        let now: Vec<String> = state.entries.iter().map(Entry::line).collect();
        format!(
            "{head}\n-- previous run --\n{}\n-- this run --\n{}",
            state.previous,
            now.join("\n")
        )
    }
}
