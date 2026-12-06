use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tar::{Archive, Builder, EntryType, Header};

const STATE_DIR_NAME: &str = ".rls-state";
const STATE_TAR_NAME: &str = "rls-state.tar";
const STATE_TMP_NAME: &str = "rls-state.tar.tmp";

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct StoredDefinition {
    pub name: String,
    pub code: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct StoredState {
    pub requires: Vec<String>,
    pub classes: Vec<StoredDefinition>,
    pub methods: Vec<StoredDefinition>,
    pub warnings: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StateUpdate {
    pub requires: Vec<String>,
    pub classes: Vec<StoredDefinition>,
    pub methods: Vec<StoredDefinition>,
    #[serde(default)]
    pub deleted_classes: Vec<String>,
    #[serde(default)]
    pub deleted_methods: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct SaveReport {
    pub added: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct HistoryVersion {
    pub version: u64,
    pub code: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct HistoryItem {
    pub name: String,
    pub versions: Vec<HistoryVersion>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StateHistory {
    pub requires: Vec<HistoryVersion>,
    pub classes: Vec<HistoryItem>,
    pub methods: Vec<HistoryItem>,
    pub warnings: Vec<String>,
    pub has_history: bool,
}

#[derive(Clone, Debug)]
struct TarEntry {
    name: String,
    data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum StateKey {
    Requires,
    Class(String),
    Func(String),
}

pub struct StateStore {
    state_dir: PathBuf,
    lock: Mutex<()>,
}

impl StateStore {
    pub fn at_startup() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self::at(cwd.join(STATE_DIR_NAME))
    }

    pub fn at(state_dir: PathBuf) -> Self {
        Self {
            state_dir,
            lock: Mutex::new(()),
        }
    }

    pub fn load(&self) -> StoredState {
        let _guard = self.lock.lock().unwrap();
        load_state(&self.state_dir)
    }

    pub fn save(&self, update: StateUpdate) -> Result<SaveReport, String> {
        let _guard = self.lock.lock().unwrap();
        save_state_update(&self.state_dir, &update)
    }

    pub fn history(&self) -> StateHistory {
        let _guard = self.lock.lock().unwrap();
        load_history(&self.state_dir)
    }

    pub fn has_history(&self) -> bool {
        self.history().has_history
    }
}

fn tar_path(state_dir: &Path) -> PathBuf {
    state_dir.join(STATE_TAR_NAME)
}

fn normalize_name(name: &str) -> &str {
    name.strip_prefix("./").unwrap_or(name)
}

fn read_tar_entries(path: &Path) -> (Vec<TarEntry>, Option<String>) {
    if !path.exists() {
        return (Vec::new(), None);
    }
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) => return (Vec::new(), Some(format!("open {}: {e}", path.display()))),
    };
    let mut archive = Archive::new(file);
    let entries = match archive.entries() {
        Ok(entries) => entries,
        Err(e) => return (Vec::new(), Some(format!("read {}: {e}", path.display()))),
    };
    let mut out = Vec::new();
    for item in entries {
        let mut entry = match item {
            Ok(entry) => entry,
            Err(e) => {
                return (
                    out,
                    Some(format!("read an entry from {}: {e}", path.display())),
                );
            }
        };
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let name = match entry.path() {
            Ok(path) => normalize_name(&path.to_string_lossy()).to_string(),
            Err(e) => {
                return (
                    out,
                    Some(format!("read an entry name from {}: {e}", path.display())),
                );
            }
        };
        let mut data = Vec::new();
        if let Err(e) = entry.read_to_end(&mut data) {
            return (
                out,
                Some(format!("read entry {name} from {}: {e}", path.display())),
            );
        }
        out.push(TarEntry { name, data });
    }
    (out, None)
}

fn write_tar_entries(path: &Path, entries: &[TarEntry]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;

    let mut bytes = Vec::new();
    {
        let mut builder = Builder::new(&mut bytes);
        for entry in entries {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Regular);
            header.set_mode(0o644);
            header.set_size(entry.data.len() as u64);
            builder
                .append_data(&mut header, entry.name.as_str(), entry.data.as_slice())
                .map_err(|e| format!("encode entry {}: {e}", entry.name))?;
        }
        builder
            .finish()
            .map_err(|e| format!("finish state tar: {e}"))?;
    }

    let tmp = parent.join(STATE_TMP_NAME);
    fs::write(&tmp, bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("replace {}: {e}", path.display()));
    }
    Ok(())
}

fn parse_version(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let version = s.parse::<u64>().ok()?;
    (version > 0).then_some(version)
}

fn parse_state_filename(name: &str) -> Option<(StateKey, u64)> {
    let parts: Vec<&str> = name.split(';').collect();
    if parts.len() == 2 && parts[0] == "requires" {
        return parse_version(parts[1]).map(|version| (StateKey::Requires, version));
    }
    if parts.len() == 3 && !parts[0].is_empty() {
        let key = match parts[1] {
            "class" => StateKey::Class(parts[0].to_string()),
            "func" => StateKey::Func(parts[0].to_string()),
            _ => return None,
        };
        return parse_version(parts[2]).map(|version| (key, version));
    }
    None
}

fn latest_entries(
    entries: &[TarEntry],
) -> (
    HashMap<StateKey, (u64, Vec<u8>)>,
    Vec<StateKey>,
    Vec<String>,
) {
    let mut latest = HashMap::new();
    let mut order = Vec::new();
    let mut warnings = Vec::new();
    for entry in entries {
        let Some((key, version)) = parse_state_filename(&entry.name) else {
            warnings.push(format!("Ignoring unrecognized state entry {}", entry.name));
            continue;
        };
        if !latest.contains_key(&key) {
            order.push(key.clone());
        }
        match latest.get(&key) {
            None => {
                latest.insert(key, (version, entry.data.clone()));
            }
            Some((old_version, _)) if version > *old_version => {
                latest.insert(key, (version, entry.data.clone()));
            }
            Some((old_version, _)) if version == *old_version => {
                warnings.push(format!(
                    "Duplicate version {version} of {}; using the later tar entry",
                    entry.name
                ));
                latest.insert(key, (version, entry.data.clone()));
            }
            _ => {}
        }
    }
    (latest, order, warnings)
}

fn parse_requires_text(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if !line.is_empty() && seen.insert(line.to_string()) {
            out.push(line.to_string());
        }
    }
    out
}

fn canonical_requires(lines: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in lines {
        let line = line.trim();
        if !line.is_empty() && seen.insert(line.to_string()) {
            out.push(line.to_string());
        }
    }
    out
}

fn serialize_requires(lines: &[String]) -> String {
    if lines.is_empty() {
        String::new()
    } else {
        let mut s = lines.join("\n");
        s.push('\n');
        s
    }
}

fn decode_utf8(data: &[u8], description: &str, warnings: &mut Vec<String>) -> Option<String> {
    match String::from_utf8(data.to_vec()) {
        Ok(text) => Some(text),
        Err(_) => {
            warnings.push(format!(
                "Ignoring {description}: contents are not valid UTF-8"
            ));
            None
        }
    }
}

fn state_from_entries(entries: &[TarEntry]) -> StoredState {
    let (latest, order, mut warnings) = latest_entries(entries);
    let mut state = StoredState {
        warnings: std::mem::take(&mut warnings),
        ..StoredState::default()
    };

    if let Some((_, data)) = latest.get(&StateKey::Requires) {
        if let Some(text) = decode_utf8(data, "the latest requires entry", &mut state.warnings) {
            state.requires = parse_requires_text(&text);
        }
    }

    for key in order {
        match key {
            StateKey::Requires => {}
            StateKey::Class(ref name) => {
                let Some((_, data)) = latest.get(&key) else {
                    continue;
                };
                if data.is_empty() {
                    continue;
                }
                let description = format!("the latest {name} class entry");
                if let Some(code) = decode_utf8(data, &description, &mut state.warnings) {
                    state.classes.push(StoredDefinition {
                        name: name.clone(),
                        code,
                    });
                }
            }
            StateKey::Func(ref name) => {
                let Some((_, data)) = latest.get(&key) else {
                    continue;
                };
                if data.is_empty() {
                    continue;
                }
                let description = format!("the latest {name} function entry");
                if let Some(code) = decode_utf8(data, &description, &mut state.warnings) {
                    state.methods.push(StoredDefinition {
                        name: name.clone(),
                        code,
                    });
                }
            }
        }
    }
    state
}

pub fn load_state(state_dir: &Path) -> StoredState {
    let path = tar_path(state_dir);
    let (entries, read_error) = read_tar_entries(&path);
    let mut state = state_from_entries(&entries);
    if state_dir.exists() && !state_dir.is_dir() {
        state.warnings.insert(
            0,
            format!(
                "State path {} exists but is not a directory",
                state_dir.display()
            ),
        );
    }
    if let Some(error) = read_error {
        state
            .warnings
            .insert(0, format!("State archive is damaged: {error}"));
    }
    state
}

fn sorted_versions(map: HashMap<u64, String>) -> Vec<HistoryVersion> {
    let mut versions = map
        .into_iter()
        .map(|(version, code)| HistoryVersion { version, code })
        .collect::<Vec<_>>();
    versions.sort_by(|a, b| b.version.cmp(&a.version));
    versions
}

fn insert_history_version(
    versions: &mut HashMap<u64, String>,
    entry_name: &str,
    version: u64,
    code: String,
    warnings: &mut Vec<String>,
) {
    if versions.insert(version, code).is_some() {
        warnings.push(format!(
            "Duplicate version {version} of {entry_name}; using the later tar entry"
        ));
    }
}

fn sorted_history_items(items: HashMap<String, HashMap<u64, String>>) -> Vec<HistoryItem> {
    let mut items = items
        .into_iter()
        .map(|(name, versions)| HistoryItem {
            name,
            versions: sorted_versions(versions),
        })
        .collect::<Vec<_>>();
    items.sort_by(|a, b| a.name.cmp(&b.name));
    items
}

pub fn load_history(state_dir: &Path) -> StateHistory {
    let path = tar_path(state_dir);
    let (entries, read_error) = read_tar_entries(&path);
    let mut warnings = Vec::new();
    let mut requires = HashMap::new();
    let mut classes: HashMap<String, HashMap<u64, String>> = HashMap::new();
    let mut methods: HashMap<String, HashMap<u64, String>> = HashMap::new();

    for entry in &entries {
        let Some((key, version)) = parse_state_filename(&entry.name) else {
            warnings.push(format!("Ignoring unrecognized state entry {}", entry.name));
            continue;
        };
        if key != StateKey::Requires && entry.data.is_empty() {
            // Zero-byte definition entries are deletion tombstones, not importable source.
            continue;
        }
        let description = format!("history entry {}", entry.name);
        let Some(code) = decode_utf8(&entry.data, &description, &mut warnings) else {
            continue;
        };
        match key {
            StateKey::Requires => {
                insert_history_version(&mut requires, &entry.name, version, code, &mut warnings)
            }
            StateKey::Class(name) => insert_history_version(
                classes.entry(name).or_default(),
                &entry.name,
                version,
                code,
                &mut warnings,
            ),
            StateKey::Func(name) => insert_history_version(
                methods.entry(name).or_default(),
                &entry.name,
                version,
                code,
                &mut warnings,
            ),
        }
    }

    if state_dir.exists() && !state_dir.is_dir() {
        warnings.insert(
            0,
            format!(
                "State path {} exists but is not a directory",
                state_dir.display()
            ),
        );
    }
    if let Some(error) = read_error {
        warnings.insert(0, format!("State archive is damaged: {error}"));
    }

    let requires = sorted_versions(requires);
    let classes = sorted_history_items(classes);
    let methods = sorted_history_items(methods);
    let has_history = !requires.is_empty() || !classes.is_empty() || !methods.is_empty();
    StateHistory {
        requires,
        classes,
        methods,
        warnings,
        has_history,
    }
}

fn next_version(latest: &HashMap<StateKey, (u64, Vec<u8>)>, key: &StateKey) -> Result<u64, String> {
    match latest.get(key) {
        None => Ok(1),
        Some((version, _)) => version
            .checked_add(1)
            .ok_or_else(|| "state version number overflow".to_string()),
    }
}

fn dedupe_definitions(defs: &[StoredDefinition]) -> Vec<StoredDefinition> {
    let mut out: Vec<StoredDefinition> = Vec::new();
    for def in defs {
        if def.name.is_empty() {
            continue;
        }
        if let Some(existing) = out.iter_mut().find(|d| d.name == def.name) {
            *existing = def.clone();
        } else {
            out.push(def.clone());
        }
    }
    out
}

fn plan_deletion_updates(
    latest: &HashMap<StateKey, (u64, Vec<u8>)>,
    deleted_classes: &[String],
    deleted_methods: &[String],
) -> Result<Vec<TarEntry>, String> {
    let mut additions = Vec::new();
    for (suffix, names) in [("class", deleted_classes), ("func", deleted_methods)] {
        let mut seen = HashSet::new();
        for name in names {
            if name.is_empty() || !seen.insert(name) {
                continue;
            }
            let key = if suffix == "class" {
                StateKey::Class(name.clone())
            } else {
                StateKey::Func(name.clone())
            };
            let needs_tombstone = latest.get(&key).is_some_and(|(_, data)| !data.is_empty());
            if !needs_tombstone {
                continue;
            }
            let version = next_version(latest, &key)?;
            additions.push(TarEntry {
                name: format!(
                    "{name};{suffix};{version}",
                    name = name,
                    suffix = suffix,
                    version = version
                ),
                data: Vec::new(),
            });
        }
    }
    Ok(additions)
}

fn plan_definition_updates(
    latest: &HashMap<StateKey, (u64, Vec<u8>)>,
    class_defs: &[StoredDefinition],
    func_defs: &[StoredDefinition],
) -> Result<Vec<TarEntry>, String> {
    let mut additions = Vec::new();
    for (suffix, defs) in [("class", class_defs), ("func", func_defs)] {
        for def in dedupe_definitions(defs) {
            let key = if suffix == "class" {
                StateKey::Class(def.name.clone())
            } else {
                StateKey::Func(def.name.clone())
            };
            let unchanged = latest
                .get(&key)
                .is_some_and(|(_, data)| data == def.code.as_bytes());
            if unchanged {
                continue;
            }
            let version = next_version(latest, &key)?;
            additions.push(TarEntry {
                name: format!("{};{suffix};{version}", def.name),
                data: def.code.into_bytes(),
            });
        }
    }
    Ok(additions)
}

pub fn save_state_update(state_dir: &Path, update: &StateUpdate) -> Result<SaveReport, String> {
    let path = tar_path(state_dir);
    let (mut entries, read_error) = read_tar_entries(&path);
    if let Some(error) = read_error {
        return Err(format!(
            "not updating the state archive because it is damaged: {error}"
        ));
    }
    let (latest, _, warnings) = latest_entries(&entries);
    let mut additions = Vec::new();

    let new_requires = canonical_requires(&update.requires);
    let had_requires = latest.contains_key(&StateKey::Requires);
    let old_requires = latest
        .get(&StateKey::Requires)
        .and_then(|(_, data)| String::from_utf8(data.clone()).ok())
        .map(|text| parse_requires_text(&text));
    if old_requires.as_ref() != Some(&new_requires) && (had_requires || !new_requires.is_empty()) {
        let version = next_version(&latest, &StateKey::Requires)?;
        additions.push(TarEntry {
            name: format!("requires;{version}"),
            data: serialize_requires(&new_requires).into_bytes(),
        });
    }

    additions.extend(plan_deletion_updates(
        &latest,
        &update.deleted_classes,
        &update.deleted_methods,
    )?);
    additions.extend(plan_definition_updates(
        &latest,
        &update.classes,
        &update.methods,
    )?);

    let added = additions.iter().map(|e| e.name.clone()).collect::<Vec<_>>();
    if !additions.is_empty() {
        entries.extend(additions);
        write_tar_entries(&path, &entries)?;
    }
    Ok(SaveReport { added, warnings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

    fn fresh_dir() -> PathBuf {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("rls-state-store-test-{}-{seq}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn entry(name: &str, data: &str) -> TarEntry {
        TarEntry {
            name: name.to_string(),
            data: data.as_bytes().to_vec(),
        }
    }

    fn definition(name: &str, code: &str) -> StoredDefinition {
        StoredDefinition {
            name: name.to_string(),
            code: code.to_string(),
        }
    }

    fn raw_names(state_dir: &Path) -> Vec<String> {
        read_tar_entries(&tar_path(state_dir))
            .0
            .into_iter()
            .map(|e| e.name)
            .collect()
    }

    #[test]
    fn state_update_deserializes_frontend_camel_case_deletions() {
        let update: StateUpdate = serde_json::from_str(
            r#"{
                "requires": [],
                "classes": [],
                "methods": [],
                "deletedClasses": ["Foo"],
                "deletedMethods": ["bar"]
            }"#,
        )
        .unwrap();
        assert_eq!(update.deleted_classes, vec!["Foo"]);
        assert_eq!(update.deleted_methods, vec!["bar"]);
    }

    #[test]
    fn state_history_serializes_has_history_as_camel_case() {
        let value = serde_json::to_value(StateHistory {
            has_history: true,
            ..StateHistory::default()
        })
        .unwrap();
        assert_eq!(value.get("hasHistory").and_then(|v| v.as_bool()), Some(true));
        assert!(value.get("has_history").is_none());
    }

    #[test]
    fn missing_state_loads_empty_without_warnings() {
        let dir = fresh_dir();
        let state = load_state(&dir);
        assert_eq!(state, StoredState::default());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn loads_highest_versions_in_tar_order() {
        let dir = fresh_dir();
        write_tar_entries(
            &tar_path(&dir),
            &[
                entry("requires;1", "require \"json\"\n"),
                entry("requires;2", "require \"set\"\nrequire \"json\"\n"),
                entry("Foo;class;1", "class Foo\nend"),
                entry("Foo;class;3", "class Foo\n  def c\n  end\nend"),
                entry("Foo;class;2", "class Foo\n  def b\n  end\nend"),
                entry("bar;func;1", "def bar\n  1\nend"),
                entry("bar;func;2", "def bar\n  2\nend"),
            ],
        )
        .unwrap();

        let state = load_state(&dir);
        assert_eq!(state.requires, vec!["require \"set\"", "require \"json\""]);
        assert_eq!(
            state.classes,
            vec![definition("Foo", "class Foo\n  def c\n  end\nend")]
        );
        assert_eq!(state.methods, vec![definition("bar", "def bar\n  2\nend")]);
        assert_eq!(state.warnings, Vec::<String>::new());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn saves_new_definitions_at_version_one() {
        let dir = fresh_dir();
        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec!["require \"json\"".to_string()],
                classes: vec![definition("Foo", "class Foo\nend")],
                methods: vec![definition("bar", "def bar\nend")],
                ..StateUpdate::default()
            },
        )
        .unwrap();
        assert_eq!(
            report.added,
            vec!["requires;1", "Foo;class;1", "bar;func;1"]
        );
        assert_eq!(raw_names(&dir), report.added);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unchanged_state_is_a_noop_and_changes_increment_versions() {
        let dir = fresh_dir();
        let initial = StateUpdate {
            requires: vec![
                "require \"json\"".to_string(),
                "require \"set\"".to_string(),
            ],
            classes: vec![definition("Foo", "class Foo\nend")],
            methods: vec![definition("bar", "def bar\n  1\nend")],
            ..StateUpdate::default()
        };
        save_state_update(&dir, &initial).unwrap();
        let same = save_state_update(&dir, &initial).unwrap();
        assert_eq!(same.added, Vec::<String>::new());
        assert_eq!(raw_names(&dir).len(), 3);

        let changed = StateUpdate {
            requires: vec!["require \"set\"".to_string()],
            classes: initial.classes.clone(),
            methods: vec![definition("bar", "def bar\n  2\nend")],
            ..StateUpdate::default()
        };
        let report = save_state_update(&dir, &changed).unwrap();
        assert_eq!(report.added, vec!["requires;2", "bar;func;2"]);
        assert_eq!(
            raw_names(&dir),
            vec![
                "requires;1",
                "Foo;class;1",
                "bar;func;1",
                "requires;2",
                "bar;func;2"
            ]
        );

        let state = load_state(&dir);
        assert_eq!(state.requires, vec!["require \"set\""]);
        assert_eq!(state.classes, initial.classes);
        assert_eq!(state.methods, vec![definition("bar", "def bar\n  2\nend")]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn duplicate_requires_are_canonicalized_before_versioning() {
        let dir = fresh_dir();
        let update = StateUpdate {
            requires: vec![
                "require \"json\"".to_string(),
                "require \"json\"".to_string(),
                String::new(),
            ],
            classes: vec![],
            methods: vec![],
            ..StateUpdate::default()
        };
        save_state_update(&dir, &update).unwrap();
        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec!["require \"json\"".to_string()],
                classes: vec![],
                methods: vec![],
                ..StateUpdate::default()
            },
        )
        .unwrap();
        assert_eq!(report.added, Vec::<String>::new());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn long_definition_names_round_trip() {
        let dir = fresh_dir();
        let long_name = "f".repeat(120);
        let code = format!("def {long_name}\nend");
        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec![],
                classes: vec![],
                methods: vec![definition(&long_name, &code)],
                ..StateUpdate::default()
            },
        )
        .unwrap();
        assert_eq!(report.added, vec![format!("{long_name};func;1")]);
        let state = load_state(&dir);
        assert_eq!(state.methods, vec![definition(&long_name, &code)]);
        assert_eq!(state.warnings, Vec::<String>::new());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn damaged_tar_is_visible_to_load_and_blocks_writes() {
        let dir = fresh_dir();
        fs::write(tar_path(&dir), b"this is not a tar archive").unwrap();
        let state = load_state(&dir);
        assert_eq!(state.requires, Vec::<String>::new());
        assert!(!state.warnings.is_empty());
        let err = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec!["require \"json\"".to_string()],
                classes: vec![],
                methods: vec![],
                ..StateUpdate::default()
            },
        )
        .unwrap_err();
        assert!(err.contains("damaged"));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn state_path_as_a_file_is_visibly_reported() {
        let path = std::env::temp_dir().join(format!("rls-state-file-test-{}", std::process::id()));
        fs::write(&path, b"not a directory").unwrap();
        let state = load_state(&path);
        assert!(state.warnings.iter().any(|w| w.contains("not a directory")));
        let err = save_state_update(
            &path,
            &StateUpdate {
                requires: vec!["require \"json\"".to_string()],
                ..StateUpdate::default()
            },
        )
        .unwrap_err();
        assert!(err.contains("create"), "unexpected error: {err}");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn deletion_tombstones_hide_definitions_and_recreate_increments_versions() {
        let dir = fresh_dir();
        save_state_update(
            &dir,
            &StateUpdate {
                requires: vec![],
                classes: vec![definition("Foo", "class Foo\nend")],
                methods: vec![definition("bar", "def bar\n  1\nend")],
                ..StateUpdate::default()
            },
        )
        .unwrap();

        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec![],
                classes: vec![],
                methods: vec![],
                deleted_classes: vec!["Foo".to_string()],
                deleted_methods: vec!["bar".to_string()],
            },
        )
        .unwrap();
        assert_eq!(report.added, vec!["Foo;class;2", "bar;func;2"]);

        let state = load_state(&dir);
        assert_eq!(state.classes, Vec::<StoredDefinition>::new());
        assert_eq!(state.methods, Vec::<StoredDefinition>::new());

        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec![],
                classes: vec![],
                methods: vec![definition("bar", "def bar\n  2\nend")],
                ..StateUpdate::default()
            },
        )
        .unwrap();
        assert_eq!(report.added, vec!["bar;func;3"]);
        assert_eq!(
            raw_names(&dir),
            vec![
                "Foo;class;1",
                "bar;func;1",
                "Foo;class;2",
                "bar;func;2",
                "bar;func;3"
            ]
        );
        let state = load_state(&dir);
        assert_eq!(state.methods, vec![definition("bar", "def bar\n  2\nend")]);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn history_lists_versions_descending_and_omits_tombstones() {
        let dir = fresh_dir();
        write_tar_entries(
            &tar_path(&dir),
            &[
                entry("requires;1", "require \"json\"\n"),
                entry("requires;2", "require \"set\"\nrequire \"json\"\n"),
                entry("Foo;class;1", "class Foo\nend"),
                entry("Foo;class;3", "class Foo\n  def c\n  end\nend"),
                entry("Foo;class;2", "class Foo\n  def b\n  end\nend"),
                entry("bar;func;1", "def bar\n  1\nend"),
                entry("bar;func;2", ""),
            ],
        )
        .unwrap();

        let history = load_history(&dir);
        assert!(history.has_history);
        assert_eq!(
            history
                .requires
                .iter()
                .map(|v| v.version)
                .collect::<Vec<_>>(),
            vec![2, 1]
        );
        assert_eq!(
            history.requires[0].code,
            "require \"set\"\nrequire \"json\"\n"
        );
        assert_eq!(history.classes.len(), 1);
        assert_eq!(history.classes[0].name, "Foo");
        assert_eq!(
            history.classes[0]
                .versions
                .iter()
                .map(|v| v.version)
                .collect::<Vec<_>>(),
            vec![3, 2, 1]
        );
        assert_eq!(history.methods.len(), 1);
        assert_eq!(
            history.methods[0]
                .versions
                .iter()
                .map(|v| v.version)
                .collect::<Vec<_>>(),
            vec![1]
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn only_tombstones_do_not_count_as_browsable_history() {
        let dir = fresh_dir();
        write_tar_entries(&tar_path(&dir), &[entry("Foo;class;1", "")]).unwrap();
        let history = load_history(&dir);
        assert!(!history.has_history);
        assert_eq!(history.classes, Vec::<HistoryItem>::new());
        let missing_dir = fresh_dir();
        let missing = load_history(&missing_dir);
        assert!(!missing.has_history);
        let _ = fs::remove_dir_all(missing_dir);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn damaged_archive_is_not_browsable_history() {
        let dir = fresh_dir();
        fs::write(tar_path(&dir), b"this is not a tar archive").unwrap();
        let history = load_history(&dir);
        assert!(!history.has_history);
        assert!(!history.warnings.is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn duplicate_history_versions_use_the_later_tar_entry_and_warn() {
        let dir = fresh_dir();
        write_tar_entries(
            &tar_path(&dir),
            &[
                entry("bar;func;1", "def bar
  1
end"),
                entry("bar;func;1", "def bar
  replacement
end"),
            ],
        )
        .unwrap();
        let history = load_history(&dir);
        assert_eq!(history.methods.len(), 1);
        assert_eq!(history.methods[0].versions.len(), 1);
        assert_eq!(history.methods[0].versions[0].code, "def bar
  replacement
end");
        assert!(
            history
                .warnings
                .iter()
                .any(|warning| warning.contains("Duplicate version 1"))
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn malformed_state_names_are_reported_and_preserved() {
        let dir = fresh_dir();
        write_tar_entries(
            &tar_path(&dir),
            &[entry("requires;one", "require \"json\"\n")],
        )
        .unwrap();
        let state = load_state(&dir);
        assert_eq!(state.requires, Vec::<String>::new());
        assert!(state.warnings.iter().any(|w| w.contains("unrecognized")));

        let report = save_state_update(
            &dir,
            &StateUpdate {
                requires: vec!["require \"json\"".to_string()],
                classes: vec![],
                methods: vec![],
                ..StateUpdate::default()
            },
        )
        .unwrap();
        assert_eq!(report.added, vec!["requires;1"]);
        assert_eq!(raw_names(&dir), vec!["requires;one", "requires;1"]);
        let _ = fs::remove_dir_all(dir);
    }
}
